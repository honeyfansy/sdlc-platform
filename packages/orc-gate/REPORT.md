# orc-gate REPORT — M-ORC-02 门禁编排（拦·机器）

> 包：`@dlc/orc-gate`（P3）· 实现 `GateChain` 接缝（run / driftCheck）· 冻结基线 commit `d8e21af`

## 1. 实现了什么

| 文件 | 职责 |
|---|---|
| `src/gate-chain.ts` | `class GateChainImpl implements GateChain`（显式标注）：L1→L2→L3 短路责任链，GateReport 唯一汇聚点 |
| `src/l1.ts` | L1 规范检查（确定性，挂载点 A）：ContractValidator 校验 metaHeader（based_on 必填/contractVersion 非空/generated_at 合法）+ artifact 基本字段非空 + 可选额外 schema |
| `src/l2.ts` | L2 确定性规则（挂载点 A）+ `driftCheck` 漂移检测纯函数；含 B1 `ac-mapping-coverage` 覆盖率规则 |
| `src/l3.ts` | `L3Evaluator` 抽象 + `MockEvaluator`（确定性）+ `writeL3Evidence`（F-405 证据链写入 ArtifactStore） |
| `src/merge-config.ts` | `GateConfig[]` → 有效门禁配置归并（门禁只严不松 F-1002） |
| `src/types.ts` | 模块内部类型（不进 contracts-internal，接缝冻结） |
| `src/coverage.ts` | **B1** AC 基线结构 + 用例计划完整度纯函数 `computeCoverage` + 形状守卫 |
| `src/coverage-gate.ts` | **B1** report-only 门禁判定 `evaluateCoverageGate`（默认门禁线 80 / 单需求下限 60） |
| `src/git-schema.ts` | **缺口⑨/⑩** 工程+git+分支完整性纯函数 `checkGitEngineeringCompleteness` + ArchitectureSchema 结构化校验 `validateArchitectureSchema` |
| `src/test-report.ts` | **缺口⑪/⑫** 测试结果全通过 pass gate `checkTestPassGate`（阶段级放行开关 + 覆盖率门槛，默认 80）+ TestResultReport 结构化校验 `validateTestResultReport` |
| `tests/*.test.ts` | 单测（内存 mock，不起真实 LLM/DB） |

> **B1 覆盖率门禁（用例计划完整度 / AC 映射率）详细说明见 [`coverage.md`](./coverage.md)**：
> 实现、覆盖率规则表、report-only 语义、遗留 TODO。

## 2. 行为语义

- **短路**：L1 不过 → `decision=block / decidedBy=l1`，不跑 L2/L3；L2 不过 → `block / l2`，不跑 L3；L1/L2 过 → L3。
- **L3 模式**：`shadow`（缺省）→ decision 最多 `flag`（不阻断流转，F-402）；`block` → flagged 时 `block`（F-402 升级路径后的严格档）。无 L3 配置 → 最后运行的确定性门禁（L2）判定放行：`pass / decidedBy=l2`（与 v0.3 pipeline.json 示例 decidedBy=l1 同构）。
- **L3 评估器异常**：只严不松——评估失败不静默放行：shadow→`flag`、block→`block`（l3={score:0,risk:high,flagged:true}）。
- **evidenceRef**：`evidence/l3/{stageId}/{artifactId}/{attempt}.json`（attempt MVP 固定 1）；证据记录含 evaluatorRef/model/promptVersion/inputs/rawOutput/ruleOverrides/createdAt，写入注入的 ArtifactStore（Claim Check，报告只存引用）；写入失败不阻断门禁判定（观测事件留痕）。
- **driftCheck**：`basedOn[key]` 与 `upstreamLatest[key]` 同时存在且不等 → stale + staleKeys。**漏登记键不属于漂移**（归 L2 `based-on-key` 规则）；语义已在 `src/l2.ts` 注释与单测固化。
- **L2 规则集**（字符串规则，未知规则=违规，不静默降严）：
  - `required-artifact-types:<t1>,<t2>` — 必需产物类型齐备
  - `based-on-key:<key>` — 每产物 based_on 必须含键
  - `checksum-present` — 每产物 checksum 非空
  - `drift-check` — 产物 based_on 与上游 stageInputs 版本对齐（stale 即违规，链内漂移阻断）
  - `ac-mapping-coverage[:<gateLine>,<floor>[,block]]` — **B1** 用例计划完整度（AC 映射率）门禁：
    双条件（总量 ≥ 门禁线默认 80 + 每需求 ≥ 单需求下限默认 60），report-only 未达标 → `flag`
    （不阻断，看板标红 + 入监控），尾参 `block` = V2 阻断模式；`decidedBy` 恒为 `l2`（确定性 L2 检查）
  - `git-engineering-completeness[:report-only]` — **缺口⑨** 完整的「修改工程 + 工程 git + 分支」：
    repo/branch 缺失 → 违规「工程 git/分支不完整」；产物里没有架构 schema 声明 → 违规
    「缺架构 schema 声明」（`report-only` 参数 = 缺声明最多 `flag` 标红不阻断，其余违规一律 `block`；
    输入来自 `L2RuleInput.gitEngineering`，缺输入即违规只严不松）
  - `architecture-schema-valid` — **缺口⑩** ArchitectureSchema 结构化字段校验
    （projectId/repo/branch 非空、repo 形如 git URL；输入来自 `L2RuleInput.architectureSchema`，
    缺输入即违规只严不松）
  - `test-result-report[:<coverageGateLine>[,flag-coverage][,minPassRate=<N>]]` — **缺口⑪/⑫ + E3 放行阈值**
    测试结果报告校验 + 全通过 pass gate：`validateTestResultReport` 结构化校验（total>=0、passed+failed<=total、
    coverage/passRate 0-100、cases status 合法）；failed>0 且未开阶段级放行 → 违规
    「测试未全通过，需全通过或开阶段级放行」（block，打回补测），`L2RuleInput.allowNonFullPass`
    （产品在页面开「允许不 100% 通过也放行」）= true → 放行附带最低通过率阈值 `minPassRate=<N>`
    （默认 100 = 必须全通过，向后兼容）：通过率低于阈值 → 违规「测试通过率 X% 低于放行阈值 Y%」
    （block，打回），达到阈值 → 仅 `flag`（放行，标红）；coverage 低于门槛
    （默认 80，首个数值参数可覆盖）→ 违规（默认 block，`flag-coverage` 尾参 = 仅 flag）；
    输入来自 `L2RuleInput.testReport`，缺输入即违规只严不松；结构非法一律 block，不被放行语义降级
- **L2 覆盖率接入**：`GateChainImpl.run` 在 gate config 声明 `ac-mapping-coverage` 时，从注入的
  `ArtifactStore` 解析 AC 基线 + 用例映射（形状识别 `isAcBaseline`/`isAcMapping`），覆盖率汇总以
  附加字段挂 `GateReport.l2.coverage`（冻结契约无该字段，pipeline.json/Dashboard 按 JSON 消费）；
  解析不到输入 → 违规（只严不松）。详见 [`coverage.md`](./coverage.md)。

## 3. 接口一致性

- 接缝签名零改动：`GateChain.run(input: GateChainInput): Promise<GateReport>` / `driftCheck(input: DriftCheckInput): Promise<DriftCheckResult>` 与 `contracts-internal/src/seams.ts` 完全一致（`class GateChainImpl implements GateChain` 由 TS 结构检查保证）。
- 依赖注入：构造函数注入 `ArtifactStore`（存 evidence）+ `Observability`（gate 事件，异步旁路不阻塞）+ 可选 `L3Evaluator`（缺省 MockEvaluator）。单测用内存 mock 实现三个接口。
- 只 import `@dlc/contracts` + `@dlc/contracts-internal`；不 import 其他 orc-* 包（AT-1/AT-2 满足，eslint `dlc/no-cross-package-imports` 零错误）。

## 4. 架构红线自检

- **AT-2**：本包不读配置库（不 import orc-config）；配置只消费 `StageConfig.gates`（由 orc-flow 下发）。
- **AT-3**：只产 GateReport 判定；未 import `StageState`、未写 `status/prevStatus/failure/basedOn/l3BlockStreak`。状态转移归 orc-flow。
- **AT-6**：`GATE_BLOCKED` 映射在编排层/HTTP 层（`http-mapping.ts`），本包只出 decision。
- 未改动 contracts / contracts-internal / eslint.config.js / turbo.json / 根 package.json / pnpm-workspace.yaml（仅按开发指南为 orc-gate 增加 `@dlc/contracts-internal` 工作区依赖并 `pnpm install` 更新 lock importer 条目）。

## 5. 单测覆盖（154 个，全绿）

- `gate-chain.test.ts`（11）：L1 短路（decidedBy=l1 且不跑 L2/L3）、L2 短路（不跑 L3）、L2 drift-check 链内阻断、shadow→flag 不阻断、shadow→pass、block→block、无 L3 配置 pass/l2、L3 评估器抛错（shadow→flag/block→block）、GateReport 聚合（三层明细+decision/decidedBy/evidenceRef+证据内容）、driftCheck stale/一致。
- `l1.test.ts`（12）：metaHeader 各字段（based_on 缺/contractVersion 空/generated_at 非法/metaHeader 缺失）、基本字段非空、多产物逐条报错、额外 schema（合法/非法 version/未知 schema 名）。
- `l2.test.ts`（12）：driftCheck 纯函数 5 例 + 规则 7 例（齐备/缺参/based-on-key/checksum/drift-check/未知规则/空规则）。
- `l3.test.ts`（6）：MockEvaluator 确定性（同输入同输出）、pass/flag/无产物场景、evidenceRef 格式与证据记录内容、无产物 `all` 占位。
- `coverage.test.ts`（14，**B1 新增**）：computeCoverage 分子/分母（testable=false 不计分母、reviewed=false 不计分子、去重、基线外 AC 忽略）、单用例映射 ≤3（恰 3 计入/超限整体不计）、按需求分组 + 未覆盖清单排序、空基线、isAcBaseline/isAcMapping 形状守卫。
- `coverage-gate.test.ts`（11，**B1 新增**）：100% pass、低于门禁线 flag（report-only）、blockMode→block（V2）、恰好等于门禁线/单需求下限（边界 ≥）、单需求低于下限 flag（防平均稀释）、自定义 gateLine/floor、covTotal=0 空分母 pass、默认常量、summary 完整输出。
- `l2-coverage.test.ts`（11，**B1 新增**）：runL2 `ac-mapping-coverage`（未达标 flag/达标 pass/缺输入违规/超限违规/参数 90,70/block 尾参/与 checksum-present 共存）+ GateChainImpl 端到端（未达标 flag·decidedBy=l2、达标 pass·l2、空 store block、未声明不解析 store）。
- `l2-git-schema.test.ts`（**缺口⑨/⑩ 新增**）：`checkGitEngineeringCompleteness` 纯函数（repo/branch 缺失违规、完整通过、缺架构 schema 声明、schema 推导/显式输入优先）+ `validateArchitectureSchema` 纯函数（必填字段非空、repo 形如 git URL、非对象输入）+ runL2 接入（`git-engineering-completeness` 默认 block / `:report-only` flag / 缺输入违规、`architecture-schema-valid` 合法通过 / 字段违规 / 缺输入违规 / 多规则共存 / git 阻断优先于 report-only）。
- `test-report.test.ts`（35，**缺口⑪/⑫ + E3 新增**）：`checkTestPassGate` 纯函数（全通过放行、failed>0 无放行 block、failed>0 + 放行 flag、放行附最低通过率阈值 minPassRate=80 时 85% 放行 / 70% block、缺省 100 必须全通过、边界 ≥、覆盖率不足默认 block / coverageBlock=false flag、门槛可配、布尔/选项对象双形态、非对象防御跳过）+ `validateTestResultReport` 纯函数（total/passed/failed 非负、passed+failed<=total、coverage/passRate 0-100、cases status 合法、非对象输入）+ runL2 接入（`test-result-report` 全通过 pass / failed>0 block / allowNonFullPass + minPassRate 阈值 flag / 通过率低于阈值 block / 覆盖率不足 / `flag-coverage` / 门槛参数 / 结构非法 block / 缺输入违规 / 放行不豁免覆盖率阻断 / 多规则共存）。

验证命令（均绿）：`pnpm --dir packages/orc-gate test` / `lint` / `build`；根 `pnpm build` 全绿（10/10）。
⚠️ 根 `pnpm test` / `pnpm lint` 当前因 **packages/orc-flow 未提交的 SK-04 并行开发文件**
（`src/sk04/`、`tests/sk04/`，另一 subagent 进行中，非本包）变红——orc-gate 在根 run 中 77/77 绿，
属工作区并行状态，交集成阶段归拢。

## 6. 遗留 TODO / 发现的问题

- `// TODO(seams)`（`src/l3.ts`）：接缝 `GateChainInput` 无 attempt 字段，evidenceRef 的 attempt 固定 1；attempt 递增（F-403 重执行）归 orc-flow 掌握，如需本包感知需接缝补字段 → 交集成阶段主 agent 裁决。
- `GateConfig[]` 归并语义（l1.schema 取首个、l3.mode 取最严、l3.evaluatorRef 取首个）为 orc-gate 侧消费约定；三层合并的“逐层加严”细节归 orc-config（AT-2），集成阶段校验两者一致性。
- evidenceRef 的 artifactId 取本阶段**首个**产物（GateReport 单 evidenceRef 字段限制）；多产物逐条证据需报告结构扩展，暂不处理。
- L1 默认只校验 metaHeader + 基本字段非空（任务规格）；`version ^vN / checksum 64-hex` 等完整 artifact-ref 约束需在 `GateConfig.l1.schema='artifact-ref.schema.json'` 时启用（单测已覆盖）。
- `drift-check` 链内规则按 `upstream.artifactId → version` 推导上游最新版本（接缝未提供 upstreamLatest，编排层可调用 `driftCheck` 方法传入显式版本表）。
- 真实 LLM 评估器（deepseek 等）、Langfuse 观测、DB/对象存储接入留集成阶段；本包已隔离在 `L3Evaluator` / `ArtifactStore` / `Observability` 接口之后。
