# SK-04 测试环节（B2）— 用例粒度档位 + 双时点调度

> 包：`@dlc/orc-flow` 子目录 `src/sk04/`（B2 交付，P1 包内扩展，不新增包、不改接缝、不改冻结文件）
> 设计依据：《SK04-用例粒度档位设计-v1.md》（v1，2026-08-27；§5.2/§5.4 采用 2026-08-28 修订口径）
> 上游依赖：`@dlc/contracts`（数据契约）+ `@dlc/contracts-internal`（`ToolExecutor` 接口，构造器注入）+ 本包既有纯函数（`FlowTemplateInterpreter.isStageReady`）

## 一、实现了什么（6 个源文件 + 4 个测试文件）

| 文件 | 职责 | 对应设计 |
|---|---|---|
| `src/sk04/types.ts` | 共享类型：`Tier`/`PromiseKind`/`CommitmentStatus`/`BatchId`/`ScenarioFacts`/`CandidateScenario`/`TierVerdict`/`CommitmentEntry`/`TestCase`/`CoverageReport`/`BatchManifest`/`GenerationSlot` | §1.2 四档、§2.2 登记表、§5.3 覆盖率、§3.4 双批次 |
| `src/sk04/tier-classifier.ts` | **档位分类器（纯函数）**：`classifyTier` 按 Q1→Q3 决策树 + 排他硬规则定档，输出 `{ scenarioId, tier, reason }`；`classifyScenarioDescription`/`extractFactsFromText` 提供描述文本启发式入口（确定性关键词，不接 LLM） | §1.3 检查清单 + 判定硬规则表 |
| `src/sk04/commitment-registry.ts` | **承诺登记表（纯函数 + 校验）**：`createCommitment*`（默认 promise 映射 e2e/api→pre、integration→draft-pre-post、unit→post）、`validateCommitment`（R1 字段级）、状态流转 `markGenerated/markReviewed/markReady`、T2 合并 `mergeCommitments`、双时点覆盖率 `computeCoverage` | §2.1 对照表、§2.2 字段、§5.2/§5.3 |
| `src/sk04/l1-checks.ts` | **L1 检查规则（纯函数）**：`checkR1`（schema）/`checkR2`（前置档 dev 前登记）/`checkR3`（前置档覆盖率门禁）/`checkR4`（T1 禁单元档）/`checkR5`（单元断言符号存在性）+ `runL1Checks` 汇总 | §7.3 职责 4、§3.1、§4.4 |
| `src/sk04/schedule.ts` | **双时点调度编排**：`Sk04Scheduler.runT1/runT2/runSchedule`（V1 串行）+ 纯函数 `planT1/planT2`/`checkGenerationPlan`/`evaluateT1Readiness`/`evaluateT2Readiness`/清单载体编解码 | §3.4 时序、§7.1 调度模型 |
| `src/sk04/index.ts` | sk04 公共出口（已并入 `src/index.ts` 的 `export *`） | — |
| `tests/sk04/{tier-classifier,commitment-registry,schedule,l1-checks}.test.ts` + `helpers.ts` | vitest 单测：**67 个用例**（决策树/硬规则/登记表校验/双时点调度/L1 规则） | 验收 1 |

## 二、核心设计决策

### 1. 档位分类（§1.3）：结构化事实 + 文本启发式双入口

- **主路径**：`classifyTier(scenario)` 读取 `ScenarioFacts`（策略阶段/人工标注的语义事实），按 Q1→Q3 决策树裁决：
  - Q1（完整业务目标：入口+出口+跨 ≥1 系统边界 或 ≥2 服务链路）→ E2E；
  - Q2（单个接口契约 + 断言基于契约字段）→ API 契约；
  - Q3（跨 ≥2 模块/服务交互）→ 集成；否则 → 单元。
- **排他硬规则内联在决策路径**，并在 `reason` 中标注触发规则：
  - E2E 排他：单接口调用 / 单服务内部逻辑 → 不算 E2E，落到下一层；未跨边界/服务链路 → 不算 E2E；
  - API 排他：跨接口完整业务流 → 升 E2E；断言内部行为 → 非契约级；
  - 集成排他：单服务内部逻辑 → 单元；
  - 单元排他：被测对象是契约可描述的接口 → 不算单元（低置信按契约级处理）。
- **便捷路径**：`classifyScenarioDescription` 先用确定性关键词规则提取事实再定档（`extractFactsFromText`），
  供"仅描述文本"场景演示；关键词规则注意了 `单服务` 与 `订单服务` 的 CJK 边界（负向断言防误命中）。

### 2. 承诺登记表（§2.2）：字段校验 + 默认映射 + 双时点口径

- `validateCommitment`：枚举/类型/必填 + reviewed 状态关联（reviewed/ready 必须有 `reviewed_at`，draft/pending-post 必须为 null）；
  可选 `strictPromiseMapping` 强制 promise 与档位默认映射一致。
- 默认 `requires_impl`：E2E/API=false（严格不依赖实现，§4.2），集成/单元=true。
- 默认 status：前置档/集成=draft，单元档=pending-post（dev 完成前恒为待补状态，**不算未兑现**，§2.2/§5.3）。
- `computeCoverage(entries, frozenACs, {scope, gate, reviewedOnly})`：
  - `scope='front'`（T1 判定）= 只计 e2e/api-contract/integration 的映射（集成草案按场景级映射计入，§2.1）；
  - `scope='total'`（T2 汇合点判定）= 全档位；单元档 pending-post 不计入 → T1 时 cov_total < 100% 为常态（§5.3）；
  - 门禁线默认 0.8（§5.4 定案：目标 100%、门禁 80%），分子 = 映射到的冻结 AC 数（分母人工签核冻结）。

### 3. 双时点调度（§3.4/§7.1）：readiness 门复用 + ToolExecutor 注入

- **T1（test-case 阶段）**：`evaluateT1Readiness` 复用 `FlowTemplateInterpreter.isStageReady`，
  对应默认模板 `test-case` 节点依赖（req×arch all + 策略 test-prep any/optional，**策略跳过不影响就绪**，§3.1）。
  通过后：档位分类 → `planT1`（只含 E2E/API/集成草案，**单元档禁止进入 T1 计划**）→ 注入的 `ToolExecutor.executeStage`
  （mock）"生成"用例 → 对账（`checkGenerationPlan`）→ **R4 校验（T1 产出单元档即视为幻觉，§4.4 规则 2）** →
  承诺登记（单元档 pending-post）+ 前置档覆盖率报告 → 用例集 v1。
- **T2（dev 完成后）**：`evaluateT2Readiness`（dev done 即就绪，dependsOn 边 dev→T2）→ `planT2`（单元 + 集成细节）→
  工具生成 → **R5 校验（单元用例断言符号 ∈ dev 产物，§4.4 规则 1）** → `mergeCommitments`（unit pending-post→draft）+
  总覆盖率报告 → 合并用例集 v2。
- **工具产物契约**：`executeStage` 返回的 `StageResult.artifacts` 须含 `sk04:json:` 前缀 uri 载体
  （`encodeCaseManifest`/`parseCaseManifest`/`findCaseManifest`），承载 `{ batch, cases }` 用例清单；调度器解析并对账。
- **V1 串行**：`runSchedule` = T1 → T2 顺序执行，任一时点失败即中止（§3.4 "V1 串行先行不返工"；DAG 并行留二期）。

### 4. L1 检查（§7.3 职责 4）：五项规则全纯函数

| 规则 | 语义 | 判定 |
|---|---|---|
| R1 | 承诺登记表 schema 校验 | 每条目过 `validateCommitment` |
| R2 | 前置档在 dev 完成前已登记 | `promise=pre` 条目须 `generated_at ≤ devCompletedAt` 且 status ∈ reviewed/ready；可校验期望场景登记完整性 |
| R3 | 前置档覆盖率门禁（T1 阻断） | `cov_front ≥ 0.8`（门禁线可覆写，§5.4） |
| R4 | T1 禁止产出单元档用例 | 用例集含 tier=unit 即违规（防幻觉伪覆盖） |
| R5 | T2 单元用例断言符号存在性 | `symbolRefs ⊆ devSymbols`，缺失即违规 |

## 三、与 SK-04 设计文档的映射

| 设计条目 | 实现位置 |
|---|---|
| §1.2 四档定义（边界/被测对象/依赖实现） | `types.ts` `Tier` + `commitment-registry.ts` `TIER_TO_REQUIRES_IMPL` |
| §1.3 Q1→Q3 决策树 + 判定硬规则 | `tier-classifier.ts` `classifyTier` |
| §2.1 粒度-承诺对照表 | `commitment-registry.ts` `TIER_TO_PROMISE`/`defaultPromiseFor`/`defaultStatusFor` |
| §2.2 承诺登记表（机器可读字段） | `types.ts` `CommitmentEntry` + `commitment-registry.ts` `validateCommitment` |
| §3.1 前置档触发（readiness 门=需求+架构+策略） | `schedule.ts` `SK04_T1_NODES`/`evaluateT1Readiness`（复用 `isStageReady`） |
| §3.2 后置档触发（dev 完成后） | `schedule.ts` `SK04_T2_NODES`/`evaluateT2Readiness` |
| §3.3 集成草案前置、细节后补 | `schedule.ts` `planT1`（integration-draft）/`planT2`（integration-detail） |
| §3.4 双时点调度时序 | `schedule.ts` `Sk04Scheduler.runT1/runT2/runSchedule` |
| §4.2 "不依赖开发实现"档位限定 | `commitment-registry.ts` `defaultRequiresImpl`（E2E/API=false） |
| §4.4 幻觉伪覆盖（规则 1/2） | `l1-checks.ts` `checkR4`/`checkR5` |
| §5.2/§5.3 双时点覆盖率（冻结 AC 口径） | `commitment-registry.ts` `computeCoverage`（scope front/total） |
| §6.2 review 阻断（HITL 回写） | `commitment-registry.ts` `markReviewed`/`markReady`（MVP 未接 HITL，见遗留） |
| §7.1 调度模型（一阶段两动作） | `schedule.ts` 整体 |
| §7.3 引擎职责清单 1~4 | 4 个源文件一一对应 |

## 四、架构红线遵守情况

- ✅ 只在 `packages/orc-flow` 内新增 `src/sk04/`（+ `tests/sk04/`）；唯一对既有文件的改动是 `src/index.ts` 增加一行 `export * from './sk04/index.js'`（本包自有文件，非冻结）。
- ✅ 只 import `@dlc/contracts` + `@dlc/contracts-internal`（`ToolExecutor` 类型，注入）；相对导入未越出本包（eslint `dlc/no-cross-package-imports` 零违规）。
- ✅ 接缝签名零改动（未动 `contracts/`、`contracts-internal/`、`eslint.config.js`、根 `package.json` 等冻结文件）。
- ✅ 复用 `FlowTemplateInterpreter.isStageReady`（`../template-interpreter.js`，本包内）。
- ✅ 现有 60 测试不破坏（现 127 全绿）；`pnpm --dir packages/orc-flow lint` 零错误；`build` 通过。

## 五、验证命令

```
pnpm --dir packages/orc-flow test     # 127 passed（60 存量 + 67 新增）
pnpm --dir packages/orc-flow lint     # 0 errors
pnpm --dir packages/orc-flow build    # tsc 通过
```

## 六、遗留 TODO（集成阶段）

1. **用例内容生成接真实 LLM**：MVP 中用例清单由注入的 mock `ToolExecutor` 产出（`sk04:json:` 载体契约）；
   生产侧由边车（`/v1/stages/run`）在 `StageContext.stageInputs` 基础上生成真实用例内容，调度器契约不变。
2. **review 节点（HITL）接线**：`markReviewed/markReady` 已提供回写入口，但 MVP 未接 `orc-human`/编排层；
   汇合点接入后 `computeCoverage({ reviewedOnly: true })` 切换为"仅已 review 映射"口径（§5.2 分子定义）。
3. **R3 覆盖率目标值配置**：门禁线 0.8 为代码默认（§5.4 目标 100%/门禁 80%）；目标值应入 F-1000 三层配置
   （团队可覆盖），不入代码——本 MVP 以门禁线判定阻断（§5.3 双时点判定）。
4. **DAG 并行（二期）**：当前 `runSchedule` 为 V1 串行；二期由编排层以 `dependsOn` 边 dev→T2 并行调度
   （§3.4），调度器 `runT1/runT2` 已按时点解耦，可直接挂载。
5. **`StageContext.stageId` 收窄**：调度器用 `as StageContext['stageId']` 断言 `'test-case'`（与 P1 引擎一致，
   `TODO(seams)`）；集成阶段裁决是否放宽联合类型。
6. **pipeline.json / 覆盖率报告落盘**：MVP 返回内存 `BatchManifest`；集成阶段输出到 pipeline.json 供 Dashboard
   （§7.3 职责 6）。
