# ADR-012 全 Agent 执行记录器：单一事件 Envelope

> 状态：🟡 提议（D2 关联键已入契约 3.3.0）｜ 日期：2026-11-30 ｜ 更新：2026-12-12
> 关联：ADR-004（事件 Claim Check）、`bhs-definition.md`、`长任务存活检测`（进展心跳）、`deployment-architecture.md`（事件三载体）
> 现有实现：`packages/observability`（span 树 / JSONL / OTLP / BHS / 成本）

## 一、问题

记录能力已经存在，但不足以支撑「全 agent、可回放、可判定」。

代码事实（`packages/contracts/src/schemas/trace-event.schema.json`）：

- 已有：`traceId / spanId / parentSpanId / type / stageId / projectId / channel / agentProfile / metrics / timestamp`；
- 缺：`runId`、`attempt`、`epoch`、`seq` —— 无法区分「同一阶段第几次执行」「同一会话第几次接管」「第几步」；
- `type` 只有 6 类（stage-start/end、gate、human-gate、tool-call、back-to-spec），**没有 step、没有 progress**；
- 没有显式 trace 根（spanType），根节点靠合成；
- OTLP 只在 `flush()` 时导出，自动落盘不触发导出。

后果：BHS 的「冗余步数」只能靠启发式、存活检测的「进展心跳」得另建通道、成本归因只能到 trace 粒度、崩溃后无法回答「跑到第几步」。

## 二、决策

**D1 一个 envelope，一套事件。**
编排侧与边车侧写同一种事件，靠 `channel` 区分来源，不建第二套时间轴。

**D2 关联键必填（六件套）。**
`traceId, spanId, parentSpanId, projectId, stageId + runId, attempt, epoch`。后三个是本 ADR 新增，缺一不可。

**D3 事件类型扩为五族。**

| 族 | 触发点 | 关键载荷 |
|---|---|---|
| `trace` | run 开始 | 根节点，声明 trace 身份 |
| `lifecycle` | run/stage/attempt 起止、重试 | status、failure.code |
| `step` | 每次 LLM 调用 / 工具调用返回 | seq、tokens、durationMs、toolName、error |
| `decision` | 门禁、审批、暂停 | decidedBy、reason、actor |
| `progress` | 心跳 | seq（单调）+ 最近事件 cursor |

原 6 类保留为兼容别名，映射到上表。

**D4 单一权威源 = JSONL；Langfuse 只是查询面。**
先写 JSONL 再推 OTLP；计数以 JSONL 为准，Langfuse 落库数只用于核对。分区键用 `projectId + traceId`，不只用 traceId。

**D5 `progress` 与存活检测共用一条通道。**
进展心跳就是 `progress` 事件，不自建第二套心跳协议。判死用 `seq` 停滞时间（no-progress 时钟），不用墙钟。

**D6 不采样。**
全量落 JSONL（append-only，永不删除），按生命周期归档 S3；Langfuse 侧可按项目开关。

**D7 导出与失败补偿。**
`flush()` 批量导出 + 显式解析 207 errors；失败事件进本地队列重传，连续失败降级为「已落盘未上报」标记，不阻塞主流程。

## 三、否决方案

| 方案 | 否决理由 |
|---|---|
| 只靠 Langfuse 存事件 | 查询面不等于事实源；207 假成功、保留期、跨版本迁移都不可控 |
| 直接用 OTel SDK 自动埋点 | workflow 内确定性红线（禁 I/O、禁真实时钟）；activity 内埋点仍要自建 envelope |
| 编排侧与边车侧各建一套事件 | 两套时间轴，回放对不上，BHS 与存活检测各算一遍 |
| 采样上报 | 观测是审计证据（N-08），抽样即丢证 |

## 四、不做什么

- 不做实时事件流（SSE/WebSocket 首期不做，轮询够用）；
- 不做事件内容全文存储（敏感/大对象走 Claim Check，只存引用）；
- 不做跨 trace 的图分析（先保证单 trace 完整）。

## 五、代价与待验证

| 项 | 影响 | 验证 |
|---|---|---|
| 契约版本变更 | `type` 枚举扩充 → contractVersion 进版，三端生成链重跑 | 生成 diff 非空即失败 |
| 事件量上升 | step 级事件使量级从「阶段」升到「每步」 | 实测单 run 事件数 × 并发 × 保留期 |
| JSONL 单文件过大 | 长 run 单 trace 可达万级事件 | 分片阈值与滚动策略 |
| 边车双写的顺序 | 崩溃时可能丢最后几条 | 与 activity 收尾顺序对齐（先 flush 再销毁） |

## 六、副作用（随本 ADR 落地）

1. `observability/REPORT.md` 的 TODO #1/#2 已过时（`projectId`/`agentProfile` 早已入 schema），需修订；
2. `span-tree.ts` 的合成根改为显式 `trace` 事件；
3. 成本归因从 trace 粒度扩展到 `projectId + stageId + attempt`；
4. 存活检测的「进展心跳」直接复用 `progress` 事件，删除重复设计。

### 落地状态（2026-12-12）

| # | 项 | 状态 |
|---|---|---|
| D2 关联键 | ✅ 契约 3.3.0：`TraceEvent` += `runId/attempt/epoch/seq`（可选），`StageContext` += `runId/attempt`；三端同批重生成，回归 51/51、55/55、breaking=0 | 
| — | 说明：**为什么先做可选而非必填**——现有生产者（编排/sidecar）尚未产出这四个键，直接必填会打断全部夹具与在跑的调用链；4.0.0 待两侧都产出后转必填 | 
| D3 事件五族 | ✅ 已落地（契约 3.4.0 + observability）。`type` 枚举扩为 11 值（五族 + 旧 6 类别名）；`kindOfEvent` 五族映射，`progress` 返回 `null` 不进树；新增 `SpanTreeSkipped` 作为「不进树」信号，`ingest` 静默忽略、不记入 diagnostics；`trace` 事件必须无父（带父即 `SpanTreeError`），且当 trace 只有一个无父 `trace` 事件时它直接充当 `tree.root`（深度整体上移一位），无则回退合成根。**未做**：`countTraceEvents` 的 4 桶未扩（`TraceSummary.eventCounts` 是多处 mock 的接缝类型，扩字段会波及 `orc-human`/`orc-flow`/`orc-gate`） | 
| D4 JSONL 权威源与分区键 | ✅ 已落地。`flush` 顺序本就是「先 append JSONL 再 OTLP 导出」，计数以 JSONL 重算；`FileJsonlSink` 路径改为 `{projectId \| _noproject}/{traceId}/{yyyy-mm}/trace-{traceId}.jsonl`，`readTrace` 跨项目段合并，`readAll` 递归不变 |
| D5 progress 心跳与存活检测同通道 | ✅ 已落地。新增 `observability/src/liveness.ts`：`isHeartbeat(event)` 只认 `progress`，`assessLiveness(events,{now,stallAfterMs})` 按 **seq 停滞**裁决 `alive/stalled/unknown`，seq 回退直接判 `stalled`，无 seq 事件判 `unknown` 不误杀；默认阈值 120s |
| D6 不采样 | ✅ 已落地。`SAMPLE_RATE = 1` 常量化并加测试断言「50 条全量导出」；降量只能在 Langfuse 查询面按项目过滤 |
| D7 导出与失败补偿 | ✅ 已落地。`flush` 把重传队列与新事件一起导出；失败入 `retryQueue`（默认上限 20000），超限最旧降级为「已落盘未上报」并计 `unreportedEvents`，主流程不阻塞；成功一次即清空并归零 `consecutiveExportFailures`（207 partial 由既有 `OtlpExportResult.errors` 解析判定为 `ok:false`） | 

**事实更正**：本 ADR 一节称"缺 attempt"，实为 **attempt 已存在**——`StageAttempt.seq` 在 `pipeline.json` 内按阶段记录尝试序，`packages/worker/src/workflows.ts` 的 `openAttempt/endAttempt` 维护它。缺的是它**没有进入事件与执行上下文**，故本次补进契约。
