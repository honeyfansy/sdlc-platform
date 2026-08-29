# B1 覆盖率门禁（用例计划完整度 / AC 映射率）— orc-gate 实现说明

> 依据：`覆盖率门禁-最终方案-20260828.md`（v1，86 行）· 冻结基线 commit `d8e21af`
> 归属：`@dlc/orc-gate`（P3 M-ORC-02）· 确定性 **L2** 检查（非 L3）· V1 **report-only**（不阻断）

## 1. 指标口径（正名）

本指标不叫"覆盖率"，而是 **用例计划完整度（AC 映射率）**——测的是「该测的写了没」（测试前门禁），
与执行率（写了真的跑没，SK-07）/ 通过率（跑了过没过，SK-07）接力，互不冒充。

| 项 | 定义 |
|---|---|
| 分母 `covTotal` | 冻结 AC 基线中 `testable=true` 的条目数（`testable=false` 不计分母，标灰展示） |
| 分子 `covFront` | 被 ≥1 条**已 review**（且未超限）用例映射的 AC 数（计划级，不含执行结果） |
| 目标 / 门禁线 | 目标 100%；门禁线 80%（默认，可配）；单需求下限 60%（默认，可配） |
| 单用例映射上限 | ≤3 个 AC（防"万能用例"）；超限映射**整体不计入分子**并报违规 |

## 2. 实现

| 文件 | 职责 |
|---|---|
| `src/coverage.ts` | `AcBaseline` / `AcItem` / `AcMapping` 结构 + 形状守卫 `isAcBaseline` / `isAcMapping` + 纯函数 `computeCoverage(acBaseline, mapping) → { covFront, covTotal, byRequirement, uncovered }` + 常量 `MAX_ACS_PER_TEST_CASE = 3` |
| `src/coverage-gate.ts` | report-only 门禁判定 `evaluateCoverageGate(input, params?) → CoverageGateResult`（decision/decidedBy='l2'/gateViolations/uncovered/CoverageSummary）+ 默认阈值常量 `DEFAULT_GATE_LINE=80` / `DEFAULT_PER_REQUIREMENT_FLOOR=60` |
| `src/l2.ts` | 新增确定性规则 **`ac-mapping-coverage`**（L2 规则机制扩展，只加不破坏现有 4 条规则） |
| `src/gate-chain.ts` | 声明该规则时从注入的 `ArtifactStore` 解析 AC 基线 + 用例映射（形状识别），L2 未达标时按 report-only 语义出 `flag`（V2 `block`），并把覆盖率汇总附加到 `GateReport.l2.coverage` |
| `src/types.ts` | 内部类型扩展：`L2RuleInput.coverage?` / `L2Result.coverage?` / `L2Result.decision?` / `L2CoverageRuleInput` |
| `src/index.ts` | 导出 coverage / coverage-gate 全部 API |
| `tests/coverage.test.ts`（14）`tests/coverage-gate.test.ts`（11）`tests/l2-coverage.test.ts`（11） | 纯函数 + 规则 + 责任链端到端测试 |

### computeCoverage 语义要点

- 分母只含 `testable=true`；`reviewed=false` 的映射不计分子；多条用例映射同一 AC 去重计 1。
- 单用例映射 >3 个 AC：**整条映射不计入分子**（防万能用例），被映射的 AC 留在未覆盖清单；
  L2 规则层另行报违规（防止静默丢弃）。
- 映射指向基线外 AC 忽略（引用完整性归 L1 校验，此处不报错）。
- `uncovered` 按需求分组输出：`[REQ-001] AC-001: <text>`（需求 id 排序、组内保持基线顺序，确定性）。
- `byRequirement` 只含 `den>0` 的需求（`testable=false` 的 AC 不计入任何分母）。

## 3. 覆盖率规则表（L2 规则字符串）

| 规则 | 参数 | 语义 | 未达标决策 |
|---|---|---|---|
| `ac-mapping-coverage` | 无 | 双条件门禁：总量 ≥80%（默认）且每需求 ≥60%（默认） | `flag`（report-only，V1） |
| `ac-mapping-coverage:90,70` | `<gateLine>,<perReqFloor>` | 自定义阈值（百分比，可配，不硬编码） | `flag` |
| `ac-mapping-coverage:block` | 尾参 `block` | 开启 V2 阻断模式 | `block` |
| `ac-mapping-coverage:80,60,block` | 组合 | 自定义阈值 + 阻断 | `block` |

- 阈值优先级：规则字符串参数 > `L2CoverageRuleInput`（`L2RuleInput.coverage`）> 模块默认（80/60）。
- 声明了规则但 `L2RuleInput.coverage` 缺失（链上 ArtifactStore 解析不到基线/映射）→ 违规
  「缺少覆盖率输入」，`passed=false`（**只严不松**：声明了规则但无法验证即不通过，不静默跳过）。
- 未知 token 忽略、阈值取值范围校验归配置层（见 TODO）。
- 与现有规则共存：`required-artifact-types` / `based-on-key` / `checksum-present` / `drift-check`
  行为不变（41 个既有测试全绿，未破坏）。

## 4. report-only 语义（V1 不阻断）

```
L1 不过            → decision=block / decidedBy=l1（短路，不跑 L2/L3）
L2 普通规则违规     → decision=block / decidedBy=l2（只严不松，不跑 L3）
L2 ac-mapping-coverage 未达标 → decision=flag / decidedBy=l2（V1 report-only：看板标红 + 入监控，不阻断流转）
L2 ac-mapping-coverage + blockMode（V2）→ decision=block / decidedBy=l2（转阻断：打回补用例）
L1/L2 过 + 无 L3   → decision=pass / decidedBy=l2
L1/L2 过 + L3      → shadow：最多 flag / block：flagged→block（既有语义不变）
```

- **覆盖率是确定性 L2 检查**：`decidedBy` 恒为 `l2`，与 L3 shadow 机制无关。
- `GateReport.l2.violations` 写入未达标项：低于门禁线说明 + 低于单需求下限的需求 + 未覆盖 AC 清单
  （按需求分组，即"待办列表"，下一轮增量生成的回流信号）。
- 未覆盖 AC 清单同时随 `GateReport.l2.coverage.uncovered` 输出：门禁通过但未达 100% 目标时
  （如 90%）仍携带待办清单，只是不触发 flag。
- `GateReport.l2.coverage`（冻结契约无该字段）：以**附加 JSON 字段**输出
  `{ acVersion, covFront, covTotal, percentage, gateLine, perRequirementFloor, belowFloorRequirements, uncovered }`，
  pipeline.json / Dashboard 按 JSON 消费（`l2.violations` 为人读文本、`l2.coverage` 为机器可读）。
- `covTotal=0`（无可测 AC）→ 空分母按 100% 达标（无未覆盖可言），基线质量闸另行把关。

## 5. GateChainImpl 数据流（接入点）

```
gate config l2.rules 含 ac-mapping-coverage
  → GateChainImpl.run 从注入 ArtifactStore 解析：
      AC 基线（优先 stageInputs，其次本阶段产物；内容形状 isAcBaseline）
      + 用例映射（优先本阶段产物，其次 stageInputs；内容形状 isAcMapping）
  → runL2(ac-mapping-coverage) → computeCoverage → evaluateCoverageGate
  → GateReport：decision（flag/block/pass）+ decidedBy=l2 + l2.violations + l2.coverage
```

## 6. 单测覆盖（36 个新增，全绿；现有 41 个保持全绿，共 77）

- `coverage.test.ts`（14）：分母（testable=false 不计）、分子（reviewed=false 不计、去重、基线外 AC 忽略）、
  单用例映射 ≤3（恰 3 计入 / 超限整体不计）、按需求分组、未覆盖清单排序、空基线、形状守卫。
- `coverage-gate.test.ts`（11）：100% pass、低于门禁线 flag、blockMode→block、恰好等于门禁线/下限（边界 ≥）、
  单需求低于下限 flag（防平均稀释）、自定义 gateLine/floor、covTotal=0 空分母 pass、默认常量、summary 完整输出。
- `l2-coverage.test.ts`（11）：runL2 规则（未达标 flag / 达标 pass / 缺输入违规 / 超限违规 / 参数 90,70 / block 尾参 /
  与 checksum-present 共存）+ GateChainImpl 端到端（未达标 flag·l2 / 达标 pass·l2 / 空 store block / 未声明不解析 store）。

验证命令（均绿）：`pnpm --dir packages/orc-gate test`（77）/ `lint` / `build`；根 `pnpm build` 10/10 绿。

> ⚠️ 根 `pnpm test` / `pnpm lint` 当前因 **packages/orc-flow 未提交的 SK-04 并行开发文件**
> （`src/sk04/`、`tests/sk04/`，另一 subagent 进行中）变红；与 orc-gate 无关（orc-gate 在根 run 中 77/77 绿），
> 属工作区并行状态，交集成阶段归拢。

## 7. 遗留 TODO

- 规则参数取值校验：gateLine/floor 超范围（如 120%）未拒绝，按配置层责任处理（只严不松原则下建议后续拒绝）。
- `GateReport.l2.coverage` 为冻结契约外的附加字段：如需契约化（进 GateReport schema），需走契约冻结流程，
  交集成阶段主 agent 裁决（当前按 JSON 附加字段消费）。
- 覆盖率证据（完整 CoverageResult JSON）未写 ArtifactStore：V1 在 report 内联；如需 Claim Check 长文本
  （未覆盖清单过长），可仿 L3 evidenceRef 模式写入 store，留 V2。
- 映射真实性证据（断言→AC 谓词推导）未实现（方案 §三.5 批判者命门条款）：当前以 reviewed 标记兜底，
  推导规则细化留 SK-04。
- 负向用例只能映射负向/边界类 AC（方案 §三.2）：`AcMapping` 无用例 tag 字段，无法在纯函数内校验，
  需映射文档扩展字段后接入（TODO）。
- 孤儿用例双向检查（有用例无映射 / 映射指向不存在用例）未实现：需比对 artifacts 与 mapping，留 V2。
- 未覆盖清单"按风险降序"排序（方案 §三.7）：V1 按需求分组 + 基线顺序（确定性），风险权重体系（D3 已排除）不做。
- 真实 ArtifactStore / 编排层落库接入（ac-baseline 快照 + maps_to 映射文档的写入与解析）留集成阶段；
  本包已隔离在 `ArtifactStore` 接口之后，单测用内存 mock。
