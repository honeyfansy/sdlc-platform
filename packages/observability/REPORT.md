# REPORT — @dlc/observability（P7 M-XCUT-01 观测监控与安全）

> subagent 交付报告。冻结基线 commit `d8e21af`；本包只依赖 `@dlc/contracts`（类型）+ `@dlc/contracts-internal`（类型），
> 未触碰 contracts / contracts-internal / eslint.config.js / turbo.json / 根 package.json / pnpm-workspace.yaml。

## 1. 实现了什么

| 模块 | 文件 | 说明 |
|---|---|---|
| span 树 | `src/span-tree.ts` | `SpanTreeBuilder`：`add`（增量）/`build`（整批）构建 trace→stage→gate/human-gate→tool-call 层级；校验 **spanId 唯一**、**parent 存在**（坏 parent 抛 `SpanTreeError`）、严格层级（`strictHierarchy`，可关）；合成 trace 根；`treeFor` 取装配结果 |
| JSONL 事实文件（Claim Check） | `src/jsonl-sink.ts` | `JsonlSink` 接口 + `FileJsonlSink`（`{dir}/{traceId}/{yyyy-mm}/trace-{traceId}.jsonl`，月份 UTC 分区，`mkdir -p` + append-only）+ `MemoryJsonlSink`（单测 stub）；`sanitizePathSegment` 防路径穿越 |
| 观测摘要 | `src/impl.ts` | `countTraceEvents`：按 type 分类计数（stage-start/end→stage，gate→gate，human-gate→humanGate，tool-call→toolCall）；`ObservabilityImpl.summarize` = 内存缓冲 + 已落盘 readTrace 合并重算（不重复、不丢失） |
| OTLP exporter | `src/otlp.ts` | `OtlpExporter` 抽象 + `MockOtlpExporter`（默认，本地 stub）+ `HttpOtlpExporter`（真实 HTTP，Node 内置 `fetch`，**默认不启用**，需显式 endpoint 或 `DLC_OTLP_ENDPOINT` env）；`/api/public/otel/v1/traces` + `x-langfuse-ingestion-version: 4` 头；**必须解析 207 响应体 `errors` 数组**（假成功 bug 防护）；`toOtlpTracePayload` OTLP/JSON 转换（traceId 32 hex / spanId 16 hex） |
| BHS | `src/bhs.ts` | `computeBhs` 纯函数：`100 - (Rf*15 + Rb*20 + Rh*30 + S*5 + T*2)`，clamp [0,100]；`extractBhsInputs` 从事件流提取 5 类指标（MVP 启发式，见文件头） |
| 成本归因（最小） | `src/cost.ts` | `sumTokens` / `tokensByTrace` / `costByTrace`（每百万 token 单价换算 USD） |
| 组合 | `src/impl.ts` | `class ObservabilityImpl implements Observability`：emit/emitBatch/summarize/flush 显式实现接缝；构造器注入 sink/exporter；缓冲超限自动落盘 |

## 2. 接口一致性

- `ObservabilityImpl implements Observability`（TS 结构检查）：`emit / emitBatch / summarize / flush` 签名与接缝一字不差，未增删改。
- `TraceSummary`：`eventCounts`（4 键）+ `traceStoreRef`（JSONL 绝对路径 / memory:// 引用）按接缝返回。
- 附加（非接缝）成员：`getDiagnostics()`（旁路诊断：validationIssues / persistenceFailures / exporterResults / totalEvents，供测试与运维）、`createObservability()` 工厂。

## 3. 单测覆盖（vitest，6 文件 52 用例全绿）

- `tests/span-tree.test.ts`（10）：层级组织/深度/父子链、stage-end 挂 stage-start、多根级 stage、重复 spanId 报错、坏 parent 报错、parent 后到报错、严格层级违规（gate 下挂 gate、tool-call 下挂 tool-call）、strictHierarchy:false 放行、空 build 报错、kindOfEvent。
- `tests/jsonl-sink.test.ts`（9）：路径布局、append/flush/readTrace 往返、跨月分区、跨 trace 一批、traceStoreRef（落盘后/缓冲未落盘/重启回填）、无目录空读、路径净化、月份 UTC。
- `tests/impl.test.ts`（10）：emit 计数、emitBatch 计数、多 trace 独立、flush 落盘 + summarize 不重复、flush 后新事件合并、flush 触发 exporter 一次、无缓冲不触发、**坏 parent/重复 spanId 事件 emit 不抛错且仍计数（旁路）**、bufferLimit 自动落盘。
- `tests/otlp.test.ts`（9）：payload 转换（hex id/name/attributes/parent）、UUID 与短 id 确定性、Mock 记录、**207+errors→ok=false 解析 errors（假成功防护）**、207+空 errors→ok=true、200/500、网络异常 status=0、版本 4 头 + content-type + body、authToken 头。
- `tests/bhs.test.ts`（11）：满分基线、5 类单项扣分、组合线性、clamp 0、干净执行全 0、Rf/Rb/Rh/S/T 提取、computeBhsFromEvents。
- `tests/cost.test.ts`（3）：sumTokens 缺失按 0、tokensByTrace、costByTrace 单价换算。

## 4. 旁路与安全约束

- **观测全程旁路**：`emit/emitBatch` 永不抛错（span 树校验异常被捕获记入 diagnostics），事件**仍然**进缓冲/落 JSONL（计数权威源不因结构问题丢事件）；不阻塞主流程、不改变流程语义。
- 真实 Langfuse **未接入**：`HttpOtlpExporter` 代码就绪但默认不构造；默认 `MockOtlpExporter`。启用 = 构造参数 `otlpEndpoint` 或 env `DLC_OTLP_ENDPOINT`（+ `DLC_OTLP_AUTH_TOKEN`）。真实服务联调留集成阶段。
- 事件目录：env `DLC_OBS_EVENTS_DIR` 或构造参数 `eventsDir`，默认 `events/`。

## 5. TODO(seams) 与发现的问题

1. **`TraceEvent` 无 `spanType` 字段**（设计文档 v0.3 契约#5 有 `spanType` + `type='trace'` 根事件，生成类型只有 `type`+`parentSpanId`）：本实现由 `type` 派生层级、trace 根为合成节点。若集成阶段需要显式 trace 根事件，需 contracts 侧补类型（见 `span-tree.ts` TODO(seams)）。
2. **`TraceEvent` 无 `projectId`**：JSONL 目录按 traceId 分区（spec 允许 projectId or traceId），见 `jsonl-sink.ts` TODO(seams)。
3. **BHS 提取为 MVP 启发式**：Rf（stage 重入）、Rb（stage-end FAILED）、Rh（tool-call error/failed）、S（步数超预估）、T（token 超基线）——真实判定（plan 差异度、文件覆盖检测等）留集成阶段；`computeBhs` 公式本身精确。
4. **OTLP id 转换**：UUID 去横线直用；非 UUID 短 id 用 sha256 截断（确定性，理论碰撞风险，MVP 可接受）。
5. **bufferLimit 自动落盘为 fire-and-forget**：`sink.append` 失败会把事件放回缓冲并记 persistenceFailures；同 trace 并发自动落盘存在理论重复追加窗口（append-only 幂等性由集成阶段与 at-least-once 语义对齐）。
6. **OTLP 导出时机**：MVP 只在 `flush()` 批量导出（Activity 后置）；自动落盘不触发导出。

## 6. 验证结果（本包）

- `pnpm --dir packages/observability test` → 6 files / 52 tests passed ✅
- `pnpm --dir packages/observability lint` → 0 error ✅
- `pnpm --dir packages/observability build` → tsc 通过 ✅
- `pnpm exec turbo run build test lint --filter=@dlc/observability` → 5/5 ✅

## 7. 根管线状态（集成门禁，非本包问题）

根 `pnpm build` / `pnpm test` 当前**变红**，失败均在**并发 subagent 正在实现的包**（不在本包改动范围）：
- `@dlc/orc-config#build`：`src/template-repository.ts(44)` / `src/config-service.ts(18)` TS 错误（P2 进行中，文件 17:04–17:06 落盘）。
- `@dlc/orc-flow#test`：`tests/state-machine.test.ts` 4 例失败（P1 进行中）。

根 `pnpm lint` → 10/10 ✅。本包在 turbo 根跑中 build/test 均通过；上述红由其他包自身代码造成，与本包无依赖关系。集成阶段各包收敛后根管线应转绿。

## 8. 遗留

- 真实 Langfuse OTLP 联调（HttpOtlpExporter 已验证 207/errors 语义，服务接入留集成阶段）。
- 单任务级熔断（观测侧反向控制 PauseCommand）未在本包实现——接缝中属 FlowEngine（P1）消费侧，本包只提供 exporter/summary 数据。
- Skill 健康趋势分（Trend = slope×0.4 + …）为长期指标，不在本 P7 范围。
