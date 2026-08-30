# M-ORC-01 流程引擎核心（跑）— P1 交付报告

> 包：`@dlc/orc-flow`（`sdlc-platform/packages/orc-flow`）
> 基线：S0/S0.5 冻结（`d8e21af`）；本报告覆盖 P1 全量实现。

## 一、实现了什么

4 个内部核心组件 + 引擎入口，全部纯逻辑优先、真实 Temporal 隔离在接口之后（内存 workflow 注册表模拟 workflow/activity 语义）：

| 组件 | 文件 | 说明 |
|---|---|---|
| `FlowTemplateInterpreter` | `src/template-interpreter.ts` | F-1000 DAG 解释器：Kahn 拓扑排序（确定性：同层按模板声明序取首个）+ 环检测（`TemplateCycleError`）+ 依赖引用缺失检测（`TemplateValidationError`）+ 运行时 readiness 门（`waitFor:'all'` 全满足 + `'any'` 组任一满足；optional 上游「已裁决」= produced(done) 或显式 skip 均满足；needs-review/failed/blocked 不满足）。纯函数、无状态。 |
| `StageStateMachine` | `src/state-machine.ts` | **StageState.status 唯一写者（AT-3）**。7 态 `pending\|in-progress\|needs-review\|done\|blocked\|failed\|skipped` + `prevStatus`。进入 needs-review 前记录 prevStatus；`approve`→恢复 prevStatus 完成态 `done`；`request-changes`/`reject`→`in-progress`（attempts+1、保留最近 failure、产物版本递增）；`skip`→`skipped` 终态；`retry`（failed/blocked→in-progress）。非法转移一律 `StateGuardError`。 |
| `PipelineRegenerator` | `src/pipeline-regenerator.ts` | 纯函数：由 stages 状态组装 `PipelineJson`（projectId + templateRef + stages map），不可变深拷贝。 |
| `FlowEngineImpl` | `src/flow-engine.ts` | `class FlowEngineImpl implements FlowEngine`。构造器注入 6 个服务接口（GateChain/HITLOrchestrator/ArtifactStore/ConfigService/ToolExecutor/Observability）+ namespace/resolveTemplate/时钟可覆写。 |
| 内置默认模板 | `src/default-template.ts` | 设计文档 §5.2 拓扑（prepare→req→arch→dev→test→doc + test-prep 可选并行轨 + test-case 汇合点 any/optional）。 |
| 内存 mock | `tests/mocks.ts` | 6 个接口的假实现（含 park/release 挂起能力 + 结果队列），供全部单测依赖注入。 |

**引擎四个接缝方法语义（I-06~I-09）：**

- `start(req)`：workflowId = `{namespace}:{projectId}`（namespace 构造可注入，默认 `dlc`）；resolveTemplate → `ConfigService.validate`（不过抛 `TemplateValidationError`）→ `mergeAndLock` 锁定快照 → `buildExecutionPlan`（有环抛 `TemplateCycleError`）→ 初始化 StageState（mode:skip 直接 skipped）→ 调度循环跑到无进展。**二次 start → `{ workflowId, alreadyRunning: true }`（模拟 Temporal `REJECT_DUPLICATE` 防双跑，不新建执行）**。
- `retryStage(signal)`：仅 `failed/blocked` 可重跑（needs-review 应走 submitDecision；pending/终态拒绝），重执行 attempts+1（状态机 `retry` 保留最近 failure），requestId 幂等（AT-5）。
- `submitDecision(input)`：仅 `needs-review` 有效；`approve`→状态机 approve→done→下游推进；`request-changes`/`reject`→状态机打回（attempts+1、版本递增）→重执行→再裁决/推进；requestId 幂等。
- `applyPause(cmd)`：`pause` 仅 `in-progress` 阶段（Set 幂等）；`resume` 仅已暂停阶段；暂停期间拒绝 retry-stage。暂停状态为引擎内存标记（StageState 无 paused 态，见 TODO）。

执行结果落态（QC-05 门禁与执行分离）：`FAILED`→failed；`GATE_BLOCKED` 或 GateChain block→blocked；`NEEDS_REVIEW` 或 StageConfig.humanGate 开启→needs-review（先记录本轮产物，prevStatus 记录在状态机内）；否则记录产物（版本单调不减：head/上轮快照/工具声明取高者，重执行 bump）→done。观测事件（stage-start/stage-end/gate/human-gate）经 Observability 旁路上报；下游调度由 readiness 门驱动（`advance` 循环）。

## 二、接口一致性（接缝签名未增删改）

`FlowEngineImpl implements FlowEngine`（TS 结构检查强制），4 方法签名与 `contracts-internal/seams.ts` 逐一一致：

```ts
start(req: StartWorkflowRequest): Promise<StartWorkflowResult>;
retryStage(signal: RetryStageSignal): Promise<void>;
submitDecision(input: SubmitDecisionInput): Promise<void>;
applyPause(cmd: PauseCommand): Promise<void>;
```

引擎内部额外提供只读辅助（非接缝）：`getPipeline(projectId)` / `listRunningWorkflows()` / `isRunning(projectId)`，供组合根/观测读取运行态。6 个服务接口全部构造器注入，单测用内存 mock，**未 import 任何其他 orc-\* 包**（AT-1 eslint 规则 + `arch:check` AT-1 ✅ 双验证）。

## 三、单测覆盖（vitest，60 用例 / 4 文件全绿）

| 文件 | 用例数 | 覆盖点 |
|---|---|---|
| `tests/template-interpreter.test.ts` | 16 | 拓扑排序（线性链/DAG/确定性）、环检测（双向环/自环）、依赖引用缺失、重复 stageId、readiness 门 all/any/optional/needs-review/failed/blocked/入口恒 ready、默认模板汇合点 any+optional 已裁决、不满足原因 |
| `tests/state-machine.test.ts` | 21 | 7 态全集、createInitial、start/complete/fail/block、enterNeedsReview 记录 prevStatus、**approve→done 恢复**、**request-changes/reject 打回（attempts+1、保留 failure、版本递增）**、**skip→skipped 终态**、retry failed/blocked→in-progress、全部非法转移守卫、bumpVersion/compareVersions |
| `tests/pipeline-regenerator.test.ts` | 3 | PipelineJson 组装（projectId/templateRef/stages）、纯函数不可变、组件门面等价 |
| `tests/flow-engine.test.ts` | 20 | **二次 start→alreadyRunning=true 防双跑**、namespace、全 DAG 跑到 done、模板环/校验失败抛错、mode:skip 可选阶段、**retryStage 门禁打回→重执行 attempts+1→done→下游继续**、执行失败重跑、非 failed/blocked 拒绝重跑、requestId 幂等（AT-5）、**approve/reject/request-changes 三分支**、humanGate 阻断式打回循环、非 needs-review 决策守卫、**applyPause pause/resume 状态守卫**（含 park 挂起中暂停、暂停期间拒绝重试）、观测事件、未知 projectId 404 类错误 |

## 四、验证命令（真实输出）

包级（在 `sdlc-platform/` 根执行）：

```
$ pnpm --dir packages/orc-flow test
  ✓ tests/pipeline-regenerator.test.ts (3 tests)
  ✓ tests/state-machine.test.ts (21 tests)
  ✓ tests/template-interpreter.test.ts (16 tests)
  ✓ tests/flow-engine.test.ts (20 tests)
  Test Files  4 passed (4) / Tests  60 passed (60)

$ pnpm --dir packages/orc-flow lint        # eslint src+ tests → 零错误
$ pnpm --dir packages/orc-flow build       # tsc -p tsconfig.json → 通过
$ pnpm --filter=@dlc/orc-flow... run build/test/lint   # 依赖闭包（contracts→contracts-internal→orc-flow）全绿
```

根门禁：

```
$ pnpm lint    → 10/10 包全绿（含 orc-flow）
$ pnpm test    → 14/17 成功；仅 @dlc/orc-config#build 失败（见下）
$ pnpm build   → 7/10 成功；仅 @dlc/orc-config#build 失败（见下）
$ pnpm arch:check → AT-1 ✅ AT-2 ✅ AT-5 ✅ AT-6 ✅；AT-3 ❌（orc-human 并行在途代码旁路）、AT-4 ❌（sidecar/.venv 第三方噪音，预置）
```

**根门禁唯一的红 = `@dlc/orc-config#build`：`src/template-repository.ts(44,10) error TS2532: Object is possibly 'undefined'`。该文件为 P2（orc-config）并行 subagent 的未提交在途代码（git status 显示 untracked），错误成因是基线 `noUncheckedIndexedAccess`，与 orc-flow 改动无关（本包未触碰 orc-config / 共享文件）。根 lint 不受影响全绿。请编排主 agent 知会 P2 修复。**

## 五、遗留 TODO（代码内 `// TODO(seams)` 标注）

1. **`StageContext.stageId` 收窄**：模板 `StageNode.stageId` 是自由字符串，而 `StageContext.stageId` 是阶段库联合类型（`'prepare'|'req'|...`）——P1 用 `as` 断言（`src/flow-engine.ts` buildStageContext）。集成阶段需裁决：放宽 StageContext 类型（推荐）或限制模板 stageId 必须命中库 id。
2. **applyPause 持久化**：StageState 7 态无 `paused`，暂停标记仅存引擎内存（`WorkflowRuntime.pausedStages`）；真实 Temporal 挂起 + 持久化留集成阶段。
3. **ArtifactStore 内容写入**：`StageResult.artifacts` 只有 Claim Check 引用（无 content），P1 引擎只做版本采纳（head + 单调不减 bump）不写内容；内容写入路径（边车→store）在集成阶段接线。产物版本语义（快照 bump vs store head）需在集成阶段统一裁决。
4. **非阻断式 humanGate（F-503）**：`HumanGateRequest.blocking=false`（仅标记不阻断）当前仍落 needs-review 态（阻塞下游）；「仅标记不阻断流转」的完整语义需 03/01 集成时细化（本包已透传 blocking 标志）。
5. **S0-4 arch:check 的 AT-3 启发式**：脚本以 `StageStateMachine.transit` 字符串识别状态机归属；本包按语义命名转移方法（start/complete/.../skip），若集成要求对齐可加 `transit` 薄别名（非接缝契约，仅脚本启发式）。
6. workflow 内存注册表无 TTL/清理：P1 防双跑语义下已完成 workflow 仍占内存，集成阶段换真实执行体后自然解决。

## 六、接缝不合理点（记录，交集成阶段主 agent 裁决，未自行改 contracts-internal）

1. **`StartWorkflowRequest` 只有 projectId，取不到模板**：引擎需知道「项目用哪个模板」才能 `mergeAndLock`。P1 用构造注入 `resolveTemplate(projectId)` 兜底（默认内置模板）——建议集成阶段在组合根统一接线，或考虑给接缝补 `getBoundTemplate(projectId)`（需主 agent 批准改 seams）。
2. **`DependsOn.waitFor` 为必填**（生成类型），而设计文档示例多处省略（`{ nodeId: "prepare" }`）——本包所有边显式写 `waitFor:'all'`，解释器对缺失值按 all 兜底（对类型不可达，仅文档与类型不一致）。
3. **`StageConfig.gates` 是数组**而 `StageConfigOverride.gates` 是单对象——合并语义（F-1002 只严不松）在 orc-config 侧实现，本包仅透传。
4. **Failure vs StageState.failure 字段形态不一致**：`StageResult.failure`（契约#1）无 `occurredAt/attempts`，`StageState.failure`（契约#2）有——引擎在落态时补 attempts 归一（缺省 1），attempts 计数权威源在状态机。

## 七、交付文件清单

```
packages/orc-flow/
├── package.json                  # 加 @dlc/contracts-internal 依赖 + vitest devDep + lint 覆盖 tests
├── src/
│   ├── index.ts                  # 公共入口（重写：导出 4 组件 + 引擎 + 错误 + 类型）
│   ├── package-meta.ts           # PACKAGE_NAME/PACKAGE_VERSION
│   ├── errors.ts                 # EngineError 族（404 类/守卫/模板环/模板校验）
│   ├── template-interpreter.ts   # FlowTemplateInterpreter + buildExecutionPlan + isStageReady
│   ├── state-machine.ts          # StageStateMachine（唯一写者）+ bumpVersion/compareVersions
│   ├── pipeline-regenerator.ts   # PipelineRegenerator + regeneratePipeline
│   ├── default-template.ts       # 内置默认 FlowTemplate
│   └── flow-engine.ts            # FlowEngineImpl implements FlowEngine
├── tests/
│   ├── mocks.ts                  # 6 接口内存 mock + harness + waitFor
│   ├── template-interpreter.test.ts   (16)
│   ├── state-machine.test.ts          (21)
│   ├── pipeline-regenerator.test.ts   (3)
│   └── flow-engine.test.ts            (20)
└── REPORT.md                     # 本报告
```

（未触碰任何冻结文件：contracts / contracts-internal / eslint.config.js / turbo.json / 根 package.json / pnpm-workspace.yaml。）

---

# 八、真实 DB 接线第三步：project_snapshot 读模型外置（pipeline 状态快照接 Postgres）

> 前置：P2 `flow_template`（orc-config）、P5 `artifact_meta`（orc-artifact）已落库；本步把
> 编排层 pipeline 状态快照（契约#2 `PipelineJson`）持久化到 `project_snapshot` 表，
> **api 重启后 Dashboard 仍能从 DB 读到状态**（数据外置最后一环）。

## 8.1 新增文件（packages/orc-flow）

| 文件 | 说明 |
|---|---|
| `src/pipeline-state-store.ts` | `PipelineStateStore` 抽象（`save(projectId, pipeline)` / `load(projectId)` / `list()`）+ `InMemoryPipelineStateStore`（Map + structuredClone 深拷贝，MVP/单测/无 DB 兜底） |
| `src/postgres-pipeline-state-store.ts` | `PostgresPipelineStateStore implements PipelineStateStore`（构造 `(poolOrConfig)`：注入 Pool / 连接串 / PoolConfig / 无参，`DATABASE_URL` 优先，同前两步）；`ensureProjectSnapshotSchema(pool)` 幂等建表 |
| `src/sql/001-project-snapshot.sql` | `project_snapshot` DDL 真源（运行时读取，build 时 cpSync 到 `dist/sql`，无第二份拷贝） |
| `tests/pipeline-state-store.test.ts` | InMemory 往返/覆盖/list/深拷贝隔离（4 用例） |
| `tests/postgres-pipeline-state-store.test.ts` | 真实库：save→load 往返、UPSERT 覆盖、list、跨实例持久化、构造注入、建表幂等（7 用例） |
| `tests/flow-engine-persist.test.ts` | 引擎注入 Postgres store：start 外置、start→approve→load 终态、**api 重启模拟（新引擎+新 Pool 仍可读）**（4 用例） |

## 8.2 `project_snapshot` 表结构（DDL 真源 `src/sql/001-project-snapshot.sql`）

```sql
CREATE TABLE IF NOT EXISTS project_snapshot (
  project_id        text        NOT NULL,
  template_ref_id   text        NOT NULL,   -- PipelineJson.templateRef 平铺（查询/索引友好）
  template_version  text        NOT NULL,
  pipeline          jsonb       NOT NULL,   -- 整个 PipelineJson（stages 嵌套完整往返）
  updated_at        timestamptz NOT NULL,   -- 最近一次落态 = 状态机时钟（max StageState.updatedAt）
  PRIMARY KEY (project_id)
);
```

- 主键 `project_id`：一行 = 一个项目**最新**快照；`save` 用 `INSERT ... ON CONFLICT (project_id) DO UPDATE`
  整个 JSONB 覆盖（UPSERT 幂等，行数不增）。
- `updated_at` 取自快照内 max `StageState.updatedAt`（引擎 `now()` 时钟），跨实例对齐引擎时钟语义
  （不采用 DB `now()`，避免与确定性时钟测试/多实例时间基准错位）。

## 8.3 FlowEngineImpl 改造点（persist 时机）

- `FlowEngineOptions` 新增**可选** `pipelineStateStore?: PipelineStateStore`（缺省 undefined =
  不持久化，**向后兼容，现有 127 用例零改动**；接口签名/状态机语义零变更）。
- 新增私有 `persist(runtime)`：`regeneratePipeline(...)` 由 stages 单真相生成快照 →
  `pipelineStateStore.save(projectId, snapshot)`。**await 语义**（与 `emit()` 同风格：旁路但同步等待，
  方法返回前快照已落库，控制面读到的一定是返回后状态；store 故障向上传播——接线错误应响亮暴露）。
  如需彻底脱离关键路径可改 fire-and-forget（见 8.5 TODO）。
- **persist 调用点（每次状态变更后）**：

| 时机 | 位置 | 落库内容 |
|---|---|---|
| start 建 runtime 后 | `start()` `workflows.set` 之后 | 初始快照（全 pending/skipped），项目启动即外置 |
| 执行结果落态后 | `applyResult()` 四个分支（failed / blocked / needs-review / done） | 每次落态的最终形态 |
| 决策落态后 | `submitDecision()` 末尾 | approve 放行 / 打回重执行后的最终形态 |
| 重试落态后 | `retryStage()` 末尾 | attempts+1 重执行后的最终形态 |
| 暂停/恢复后 | `applyPause()` 末尾 | 刷新快照（paused 为引擎内存态，StageState 无该列，内容不变，见 TODO） |

## 8.4 与 Temporal 断点续跑的关系（读模型投影，非执行源）

- `project_snapshot` 是**控制面读模型**：api 重启后 Dashboard/项目列表经 `load/list` 恢复视图，
  是「最后一次落库」的状态投影。
- **不是执行源**：断点续跑/执行重放语义仍由 Temporal durable execution 兜底（workflow/activity
  历史是权威执行记录）；本表不参与执行恢复，二者职责分离——引擎内存 workflow 注册表模拟
  Temporal 期间，本表是唯一的跨重启状态视图。

## 8.5 遗留 TODO

1. **paused 态不入快照**：`applyPause` 落库时 StageState 无 `paused` 列（既有 TODO#2），
   暂停标记仅引擎内存；若控制面需展示暂停态，需给快照补 paused 字段（集成阶段裁决）。
2. **审计日志 audit_log 复用此模式**：本步的 `PipelineStateStore`（接口 + 内存 + Postgres 实现 +
   DDL 真源 + 幂等建表 + 跨实例测试）是标准接线样板；后续 audit_log（状态变更审计、决策记录）
   应复用同一模式：`src/audit-*.ts` + `src/sql/00X-audit-log.sql` + ensure 幂等建表 + UPSERT。
3. **fire-and-forget 变体**：若投影写入延迟成为关键路径负担，可提供
   `pipelineStateStore` 包装器（队列 + 失败重试）将 save 移出状态转移关键路径；
   当前阶段（每阶段一次 UPSERT 量级）await 足够。

## 8.6 验证（真实输出）

```
$ pnpm --dir packages/orc-flow test        # 11 文件 142 用例全绿（127 存量 + 15 新增）
$ pnpm --dir packages/orc-flow lint       # eslint 零错误
$ pnpm --dir packages/orc-flow build      # tsc + cpSync dist/sql ✅
$ pnpm build / lint / test                # 根 turbo 22/22 全绿
$ pnpm arch:check                         # AT-1~AT-6 6/6 PASS（扫描 92 文件）
```

变更集：仅 `packages/orc-flow/**` + `pnpm-lock.yaml`（pg ^8.23.0 / @types/pg ^8.23.1 / @types/node ^24.13.3，
复用树内既有版本，无新增第三方依赖树）。未触碰任何冻结文件。

---

# 九、真实 DB 接线第四步：audit_log 审计链（关键动作审计接 Postgres，N-08 审计要求）

> 前置：P2 `flow_template`、P5 `artifact_meta`、本包第三步 `project_snapshot` 已落库；本步把
> 编排层**关键动作审计链**（启动/落态/决策/重跑/暂停）持久化到 `audit_log` 表，
> 满足 Level 2 Traceability（可追溯性）治理审计要求：谁在什么时间对哪个项目/阶段做了什么动作、
> 裁决/原因/requestId，**append-only 不可篡改**。

## 9.1 新增文件（packages/orc-flow）

| 文件 | 说明 |
|---|---|
| `src/audit-repository.ts` | `AuditAction`（9 值）`AuditRecord` `AuditRepository` 抽象（`append` / `list(filter?)`）+ `InMemoryAuditRepository`（数组 append + 浅拷贝隔离，MVP/单测/无 DB 兜底） |
| `src/postgres-audit-repository.ts` | `PostgresAuditRepository implements AuditRepository`（构造 `(poolOrConfig)`：注入 Pool / 连接串 / PoolConfig / 无参，`DATABASE_URL` 优先，同前三步）；`ensureAuditLogSchema(pool)` 幂等建表 |
| `src/sql/001-audit-log.sql` | `audit_log` DDL 真源（运行时读取，build 时 cpSync 到 `dist/sql`，无第二份拷贝） |
| `tests/audit-repository.test.ts` | InMemory：append/list 往返、append 幂等（两条）、timestamp 升序、projectId/stageId 过滤、记录隔离（5 用例） |
| `tests/postgres-audit-repository.test.ts` | 真实库：append→list 往返、append 幂等（重复 append 两行，append-only 不覆盖）、**持久化验证（append 后新 Pool 新实例 list 读到）**、ORDER BY timestamp ASC + 同毫秒 id 序、组合过滤、构造注入、env 兜底、建表幂等（8 用例） |
| `tests/flow-engine-audit.test.ts` | 引擎注入 Postgres 仓储：start→approve→retry 审计链（workflow-start/approve/retry-stage + stage-blocked/stage-done，含 reviewer/decision/reason/requestId 断言）；**审计 append 失败不阻断主流程**（2 用例） |

## 9.2 `audit_log` 表结构（DDL 真源 `src/sql/001-audit-log.sql`）

```sql
CREATE TABLE IF NOT EXISTS audit_log (
  id          bigserial    PRIMARY KEY,
  action      text         NOT NULL,   -- AuditAction：workflow-start/stage-done/stage-blocked/
                                       -- approve/reject/request-changes/retry-stage/pause/resume
  actor       text         NOT NULL,   -- 决策类 = decision.reviewer（审查人）；引擎系统动作 = 'system'
  project_id  text         NOT NULL,
  stage_id    text,
  request_id  text,                    -- 命令幂等键（AT-5），审计侧按命令追溯
  decision    text,                    -- 决策内容（approve/reject/request-changes），仅决策类携带
  reason      text,                    -- 决策 comment / 门禁拦截摘要 / 重跑原因 / 暂停原因
  timestamp   timestamptz  NOT NULL    -- 引擎 now()（ISO 字符串），跨实例对齐引擎时钟语义
);
CREATE INDEX IF NOT EXISTS audit_log_project_ts_idx ON audit_log (project_id, timestamp);
CREATE INDEX IF NOT EXISTS audit_log_stage_ts_idx ON audit_log (stage_id, timestamp);
```

## 9.3 append-only 语义

- `PostgresAuditRepository.append` 为**纯 INSERT**（无 UPDATE/DELETE），一行 = 一条不可变审计事实；
  `id bigserial` 单调主键，`list` 按 `ORDER BY timestamp ASC, id ASC`（同毫秒内按写入序稳定）。
- 与观测 TraceEvent（span 树，可聚合可丢弃）职责不同：审计链是**治理审计事实**，必须持久可追溯
  （Level 2 Traceability 指标；返工/缺陷泄漏度量需要「谁在何时因何放行/打回」的证据链）。
- `list(filter?: { projectId?; stageId? })`：动态 WHERE + 参数绑定，无过滤 = 全量（按时间序）。

## 9.4 FlowEngineImpl 审计动作点（FlowEngineOptions 新增可选 `auditRepository?: AuditRepository`）

缺省 undefined = 不审计（**向后兼容，现有 142 用例零改动**；接口签名/状态机语义零变更）。
新增私有 `audit(runtime, input)`：projectId 自动取 runtime，timestamp 用 `this.now()`；
**append 失败 try/catch 响亮记日志但不抛**（审计旁路，与观测 `emit()` 同风格）。

| 动作点 | 位置 | AuditRecord（action / actor / 关键字段） |
|---|---|---|
| 启动 | `start()` workflows.set 后 | `workflow-start` / system |
| 落态 | `applyResult()` 成功分支 | `stage-done` / system / stageId |
| 落态 | `applyResult()` 门禁拦截分支 | `stage-blocked` / system / stageId / reason=门禁拦截摘要（toFailure.reason） |
| 决策 | `submitDecision()` 幂等去重后 | `approve`\|`reject`\|`request-changes` / actor=decision.reviewer / decision=decision.decision / reason=comment / requestId=input.requestId |
| 重跑 | `retryStage()` 幂等去重后 | `retry-stage` / system / reason=signal.reason / requestId=signal.requestId |
| 暂停/恢复 | `applyPause()` 状态守卫通过后 | `pause`\|`resume` / system / reason=cmd.reason |

审计时机与幂等：命令类（决策/重跑）在 `processedRequests.add`（AT-5 幂等标记）**之后、状态转移之前**
append——重复 requestId 不重复入链；决策先于打回重执行落审计，时间序与语义一致。FAILED /
needs-review 落态不产生审计记录（见 9.5 TODO#1 门禁判定审计待定案）。

## 9.5 遗留 TODO

1. **门禁判定审计待定案**：当前 `stage-blocked` 只覆盖「门禁拦截落态」；门禁**放行判定本身**
   （GateReport pass/flag、L1/L2/L3 各自结论）是否入审计链未定案——`GateReport` 属 orc-gate(02)
   产物，落审计需跨模块裁决（集成阶段与 orc-gate 对齐，或仅保留 blocked 落态审计）。
   FAILED / needs-review 落态同理：本步按 spec 只审 done/blocked，执行失败与人工挂起是否
   需审计由集成阶段按可追溯性指标细化。
2. **审计与 Temporal 事件历史对账**：audit_log（治理审计事实）与 Temporal 事件历史（执行重放依据）
   职责分离；待 Temporal 真实接线后需对账方案：以 requestId/traceId 关联，审计链只记关键动作、
   执行细节归 Temporal，避免双写冗余（集成阶段定案）。
3. **CommandEnvelope 全量接入**：本步审计字段（requestId/action/actor/decision/reason）取自
   `SubmitDecisionInput`/`RetryStageSignal`/`PauseCommand`；FR-01 `CommandEnvelope`（含 traceId/
   payload）的 HTTP 层封装与审计侧 traceId 关联在 api 组合根接线时补齐。

## 9.6 验证（真实输出）

```
$ pnpm --dir packages/orc-flow test        # 14 文件 157 用例全绿（142 存量 + 15 新增）
$ pnpm --dir packages/orc-flow lint       # eslint 零错误
$ pnpm --dir packages/orc-flow build      # tsc + cpSync dist/sql（001-audit-log.sql 已入 dist/sql）✅
$ pnpm build / lint / test                # 根 turbo 22/22 全绿
$ pnpm arch:check                         # AT-1~AT-6 6/6 PASS（扫描 94 文件）
```

变更集：仅 `packages/orc-flow/**`（src + tests + REPORT.md），无 lockfile 变更（pg 为既有依赖）。
未触碰任何冻结文件（contracts / contracts-internal / eslint.config.js / turbo.json / 根 package.json /
pnpm-workspace.yaml）。
