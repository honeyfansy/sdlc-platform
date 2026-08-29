# 成本治理实现说明（B4：F-701~F-704）

> 实现位置：`src/cost.ts`（@dlc/observability，M-XCUT-01 观测横切）。
> 在 P7 已有 token 计数（`sumTokens` / `tokensByTrace` / `costByTrace`）之上扩展，
> 只 import `@dlc/contracts`（TraceEvent）+ `@dlc/contracts-internal`（PauseCommand），
> 未触碰任何冻结文件；现有 52 个测试零改动。

## 1. 功能清单

| 需求 | 实现 | 签名 | 说明 |
|---|---|---|---|
| F-701 费用记录 | `recordTokenCost` | `(tokens, unitCostUsdPer1k?) → { tokens, costUsd }` | `costUsd = tokens/1000 × 单位成本`；单位成本缺省从 env `DLC_TOKEN_COST_USD_PER_1K` 读，缺失/非法回落 `DEFAULT_TOKEN_COST_USD_PER_1K = 0.002`（占位常量，真实模型定价留集成阶段）；非法 token 数（负/NaN）按 0 |
| F-702 成本归因 | `attributeCost` | `(events, unitCostUsdPer1k?) → Record<traceId, {tokens, costUsd}>` | MVP 按 **traceId** 归因；projectId/stageId 维度留扩展点（见遗留 TODO） |
| F-703 软阈值提醒 | `checkSoftThreshold` | `(accruedUsd, softLimitUsd) → { breach, message? }` | 累计 ≥ 软阈值 → breach + 提醒文案；软阈值默认 = 硬阈值 × 0.8（`SOFT_THRESHOLD_RATIO` / `softLimitFromHard`） |
| F-704 硬阈值自动暂停 | `checkHardThreshold` | `(accruedUsd, hardLimitUsd, ctx:{projectId,stageId}) → PauseCommand \| null` | 超支 → `{projectId, stageId, action:'pause', reason}`；未超支 → null。**只产出命令，不执行**（执行经 orc-flow 状态守卫，AT-3） |
| 组合流程 | `CostGovernor` | `new CostGovernor({unitCostUsdPer1k?, hardLimitUsd?, softLimitUsd?})` → `evaluate(events, ctx)` | 记录→归因→软阈值提醒→硬阈值暂停命令 一步到位；最小状态 = 累计 `accruedTokens/accruedUsd`（跨批单任务粒度判定），`reset()` 重置 |

配套工具：`resolveUnitCostUsdPer1k(env?)`（env 解析，现读便于测试注入）、`softLimitFromHard(hard)`。

## 2. 判定语义与旁路约束

- **阈值判定口径 = 累计成本**：CostGovernor 跨批累加（单任务粒度，F-704 语义），`checkSoft/HardThreshold` 的 `accruedUsd` 即累计值。
- **F-704 只建议不执行**：`PauseCommand` 是 @dlc/contracts-internal 中 `FlowEngine.applyPause(I-09)` 的输入；本包是观测旁路，只产出命令对象，不调用任何流程接口、不写 StageState（AT-3 状态机唯一属主 = orc-flow）。真正的暂停由集成阶段把命令交给 orc-flow 状态守卫执行。
- **软阈值通知去重**：`checkSoftThreshold` 为纯函数，每次 ≥ 软阈值都返回 breach；"只提醒一次 / 渠道通知"属集成阶段职责（最小状态原则，本包不做通知副作用）。
- **成本口径**：tokens 取 `TraceEvent.metrics.tokens`（输入 token 口径，MVP 简化，与 P7 `sumTokens` 一致）。

## 3. 测试覆盖（tests/cost.test.ts，新增 17 例，总 20 例）

- token 基础（P7 原有 3 例不动）：sumTokens / tokensByTrace / costByTrace。
- F-701：token→费用换算、非法 token 按 0、env 默认 + 非法 env 回落占位常量。
- F-702：按 traceId 归因（含缺失 tokens 按 0）、空事件集。
- F-703：≥ 软阈值 breach + message、< 软阈值无 message、0.8× 默认比例。
- F-704：超支产 PauseCommand（action=pause / projectId / stageId / reason）、未超支 null、纯函数无副作用（只产命令不执行）。
- CostGovernor：单批全链路、跨批累计触发软阈值（0.8×）、硬阈值超支产命令、显式注入覆盖默认、reset 清空、未配置硬阈值恒 null。

验证：`pnpm --dir packages/observability test` → 6 files / **69 passed**（52 原有 + 17 新增）；
`lint` 0 error；`build` tsc 通过；`turbo run build test lint --filter=@dlc/observability` 5/5 ✅。

## 4. 遗留 TODO

1. **projectId / stageId 归因维度**：`TraceEvent` 无 `projectId` 字段（P7 已知 TODO，REPORT.md §5.2）。
   MVP 只按 traceId 归因；待 contracts 补字段后，可在 `attributeCost` 外层按 trace 挂靠
   projectId/stageId 聚合（函数签名不变，仅扩展维度）。
2. **单位成本为占位常量**：`DEFAULT_TOKEN_COST_USD_PER_1K = 0.002` 是占位；真实模型定价（按模型/供应商区分）
   留集成阶段注入。
3. **通知渠道 / 去重**：F-703 提醒文案已就绪，通知动作（平台内/IM/邮件，F-1205）与"只提醒一次"留集成阶段。
4. **暂停命令执行**：F-704 只产出 PauseCommand；把命令交给 orc-flow `applyPause` 状态守卫执行 +
   通知人（F-704"通知人"）留集成阶段。
5. **重复评估幂等**：CostGovernor 最小状态累加；同批事件重复 evaluate 会重复累计，去重/幂等由集成阶段与事件流语义对齐。
