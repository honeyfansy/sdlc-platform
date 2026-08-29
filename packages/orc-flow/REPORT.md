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
