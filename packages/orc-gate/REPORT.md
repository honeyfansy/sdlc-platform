# orc-gate REPORT — M-ORC-02 门禁编排（拦·机器）

> 包：`@dlc/orc-gate`（P3）· 实现 `GateChain` 接缝（run / driftCheck）· 冻结基线 commit `d8e21af`

## 1. 实现了什么

| 文件 | 职责 |
|---|---|
| `src/gate-chain.ts` | `class GateChainImpl implements GateChain`（显式标注）：L1→L2→L3 短路责任链，GateReport 唯一汇聚点 |
| `src/l1.ts` | L1 规范检查（确定性，挂载点 A）：ContractValidator 校验 metaHeader（based_on 必填/contractVersion 非空/generated_at 合法）+ artifact 基本字段非空 + 可选额外 schema |
| `src/l2.ts` | L2 确定性规则（挂载点 A）+ `driftCheck` 漂移检测纯函数 |
| `src/l3.ts` | `L3Evaluator` 抽象 + `MockEvaluator`（确定性）+ `writeL3Evidence`（F-405 证据链写入 ArtifactStore） |
| `src/merge-config.ts` | `GateConfig[]` → 有效门禁配置归并（门禁只严不松 F-1002） |
| `src/types.ts` | 模块内部类型（不进 contracts-internal，接缝冻结） |
| `tests/*.test.ts` | 41 个单测（内存 mock，不起真实 LLM/DB） |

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

## 3. 接口一致性

- 接缝签名零改动：`GateChain.run(input: GateChainInput): Promise<GateReport>` / `driftCheck(input: DriftCheckInput): Promise<DriftCheckResult>` 与 `contracts-internal/src/seams.ts` 完全一致（`class GateChainImpl implements GateChain` 由 TS 结构检查保证）。
- 依赖注入：构造函数注入 `ArtifactStore`（存 evidence）+ `Observability`（gate 事件，异步旁路不阻塞）+ 可选 `L3Evaluator`（缺省 MockEvaluator）。单测用内存 mock 实现三个接口。
- 只 import `@dlc/contracts` + `@dlc/contracts-internal`；不 import 其他 orc-* 包（AT-1/AT-2 满足，eslint `dlc/no-cross-package-imports` 零错误）。

## 4. 架构红线自检

- **AT-2**：本包不读配置库（不 import orc-config）；配置只消费 `StageConfig.gates`（由 orc-flow 下发）。
- **AT-3**：只产 GateReport 判定；未 import `StageState`、未写 `status/prevStatus/failure/basedOn/l3BlockStreak`。状态转移归 orc-flow。
- **AT-6**：`GATE_BLOCKED` 映射在编排层/HTTP 层（`http-mapping.ts`），本包只出 decision。
- 未改动 contracts / contracts-internal / eslint.config.js / turbo.json / 根 package.json / pnpm-workspace.yaml（仅按开发指南为 orc-gate 增加 `@dlc/contracts-internal` 工作区依赖并 `pnpm install` 更新 lock importer 条目）。

## 5. 单测覆盖（41 个，全绿）

- `gate-chain.test.ts`（11）：L1 短路（decidedBy=l1 且不跑 L2/L3）、L2 短路（不跑 L3）、L2 drift-check 链内阻断、shadow→flag 不阻断、shadow→pass、block→block、无 L3 配置 pass/l2、L3 评估器抛错（shadow→flag/block→block）、GateReport 聚合（三层明细+decision/decidedBy/evidenceRef+证据内容）、driftCheck stale/一致。
- `l1.test.ts`（12）：metaHeader 各字段（based_on 缺/contractVersion 空/generated_at 非法/metaHeader 缺失）、基本字段非空、多产物逐条报错、额外 schema（合法/非法 version/未知 schema 名）。
- `l2.test.ts`（12）：driftCheck 纯函数 5 例 + 规则 7 例（齐备/缺参/based-on-key/checksum/drift-check/未知规则/空规则）。
- `l3.test.ts`（6）：MockEvaluator 确定性（同输入同输出）、pass/flag/无产物场景、evidenceRef 格式与证据记录内容、无产物 `all` 占位。

验证命令（均绿）：`pnpm --dir packages/orc-gate test` / `lint` / `build`；根 `pnpm build/test/lint` 通过（turbo 全包）。

## 6. 遗留 TODO / 发现的问题

- `// TODO(seams)`（`src/l3.ts`）：接缝 `GateChainInput` 无 attempt 字段，evidenceRef 的 attempt 固定 1；attempt 递增（F-403 重执行）归 orc-flow 掌握，如需本包感知需接缝补字段 → 交集成阶段主 agent 裁决。
- `GateConfig[]` 归并语义（l1.schema 取首个、l3.mode 取最严、l3.evaluatorRef 取首个）为 orc-gate 侧消费约定；三层合并的“逐层加严”细节归 orc-config（AT-2），集成阶段校验两者一致性。
- evidenceRef 的 artifactId 取本阶段**首个**产物（GateReport 单 evidenceRef 字段限制）；多产物逐条证据需报告结构扩展，暂不处理。
- L1 默认只校验 metaHeader + 基本字段非空（任务规格）；`version ^vN / checksum 64-hex` 等完整 artifact-ref 约束需在 `GateConfig.l1.schema='artifact-ref.schema.json'` 时启用（单测已覆盖）。
- `drift-check` 链内规则按 `upstream.artifactId → version` 推导上游最新版本（接缝未提供 upstreamLatest，编排层可调用 `driftCheck` 方法传入显式版本表）。
- 真实 LLM 评估器（deepseek 等）、Langfuse 观测、DB/对象存储接入留集成阶段；本包已隔离在 `L3Evaluator` / `ArtifactStore` / `Observability` 接口之后。
