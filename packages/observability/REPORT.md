# REPORT — @dlc/observability（P7 M-XCUT-01 观测监控与安全）

> subagent 交付报告。冻结基线 commit `d8e21af`；本包只依赖 `@dlc/contracts`（类型）+ `@dlc/contracts-internal`（类型），
> 未触碰 contracts / contracts-internal / eslint.config.js / turbo.json / 根 package.json / pnpm-workspace.yaml。

## 1. 实现了什么

| 模块 | 文件 | 说明 |
|---|---|---|
| span 树 | `src/span-tree.ts` | `SpanTreeBuilder`：`add`（增量）/`build`（整批）构建 trace→stage→gate/human-gate→tool-call 层级；校验 **spanId 唯一**、**parent 存在**（坏 parent 抛 `SpanTreeError`）、严格层级（`strictHierarchy`，可关）；合成 trace 根；`treeFor` 取装配结果 |
| JSONL 事实文件（Claim Check） | `src/jsonl-sink.ts` | `JsonlSink` 接口 + `FileJsonlSink`（`{dir}/{projectId\|_noproject}/{traceId}/{yyyy-mm}/trace-{traceId}.jsonl`，月份 UTC 分区，`mkdir -p` + append-only）+ `MemoryJsonlSink`（单测 stub）；`sanitizePathSegment` 防路径穿越 |
| 观测摘要 | `src/impl.ts` | `countTraceEvents`：按 type 分类计数（stage-start/end→stage，gate→gate，human-gate→humanGate，tool-call→toolCall）；`ObservabilityImpl.summarize` = 内存缓冲 + 已落盘 readTrace 合并重算（不重复、不丢失） |
| OTLP exporter | `src/otlp.ts` | `OtlpExporter` 抽象 + `MockOtlpExporter`（默认，本地 stub）+ `HttpOtlpExporter`（真实 HTTP，Node 内置 `fetch`，**默认不启用**，需显式 endpoint 或 `DLC_OTLP_ENDPOINT` env）；`/api/public/otel/v1/traces` + `x-langfuse-ingestion-version: 4` 头；**必须解析 207 响应体 `errors` 数组**（假成功 bug 防护）；`toOtlpTracePayload` OTLP/JSON 转换（traceId 32 hex / spanId 16 hex） |
| BHS | `src/bhs.ts` | `computeBhs` 纯函数：总分 = `100 - Σ(维度扣分×权重)`，clamp [0,100]；权重可配置（默认 `DEFAULT_BHS_WEIGHTS` 15/20/30/5/2，试点后校准）；`computeDimensions` 出五独立维度分（0-100 不带权重）；`extractBhsInputs` 从事件流提取 5 类指标（MVP 启发式，行业命名 planAdherence/toolRepetition/toolHallucination/stepEfficiency/tokenAnomaly，见文件头） |
| 成本归因（最小） | `src/cost.ts` | `sumTokens` / `tokensByTrace` / `costByTrace`（每百万 token 单价换算 USD） |
| **成本治理闭环（B4）** | `src/cost.ts` | **F-701** `recordTokenCost`（token→费用，单位成本可配：env `DLC_TOKEN_COST_USD_PER_1K`，缺省占位常量 0.002）；**F-702** `attributeCost`（按 traceId 归因，projectId/stageId 维度留扩展点）；**F-703** `checkSoftThreshold`（累计 ≥ 软阈值 → breach+message，软阈值默认=硬阈值×0.8）；**F-704** `checkHardThreshold`（超支产 `PauseCommand`，**只产出不执行**）；`CostGovernor`（注入 unitCost/软硬阈值，组合 记录→归因→阈值判定→暂停命令，最小累计状态 + `reset`）。详见 `src/cost.md` |
| 组合 | `src/impl.ts` | `class ObservabilityImpl implements Observability`：emit/emitBatch/summarize/flush 显式实现接缝；构造器注入 sink/exporter；缓冲超限自动落盘 |

## 2. 接口一致性

- `ObservabilityImpl implements Observability`（TS 结构检查）：`emit / emitBatch / summarize / flush` 签名与接缝一字不差，未增删改。
- `TraceSummary`：`eventCounts`（4 键）+ `traceStoreRef`（JSONL 绝对路径 / memory:// 引用）按接缝返回。
- 附加（非接缝）成员：`getDiagnostics()`（旁路诊断：validationIssues / persistenceFailures / exporterResults / totalEvents，供测试与运维）、`createObservability()` 工厂。

## 3. 单测覆盖（vitest，6 文件 69 用例全绿）

- `tests/span-tree.test.ts`（10）：层级组织/深度/父子链、stage-end 挂 stage-start、多根级 stage、重复 spanId 报错、坏 parent 报错、parent 后到报错、严格层级违规（gate 下挂 gate、tool-call 下挂 tool-call）、strictHierarchy:false 放行、空 build 报错、kindOfEvent。
- `tests/jsonl-sink.test.ts`（9）：路径布局、append/flush/readTrace 往返、跨月分区、跨 trace 一批、traceStoreRef（落盘后/缓冲未落盘/重启回填）、无目录空读、路径净化、月份 UTC。
- `tests/impl.test.ts`（10）：emit 计数、emitBatch 计数、多 trace 独立、flush 落盘 + summarize 不重复、flush 后新事件合并、flush 触发 exporter 一次、无缓冲不触发、**坏 parent/重复 spanId 事件 emit 不抛错且仍计数（旁路）**、bufferLimit 自动落盘。
- `tests/otlp.test.ts`（9）：payload 转换（hex id/name/attributes/parent）、UUID 与短 id 确定性、Mock 记录、**207+errors→ok=false 解析 errors（假成功防护）**、207+空 errors→ok=true、200/500、网络异常 status=0、版本 4 头 + content-type + body、authToken 头。
- `tests/bhs.test.ts`（24）：满分基线、5 类单项扣分、组合线性、clamp 0、旧缩写 rf/rb/rh/s/t 兼容读入、默认权重常量、权重自定义（部分覆盖/全量/权重 0/默认等价）、五独立分 computeDimensions（全 100/独立/clamp/不带权重/旧名）、extractBhsInputs 行业命名提取（干净全 0/仅新名/五维提取）、computeBhsFromEvents（总分+五独立分+输入、权重透传）。
- `tests/cost.test.ts`（20，其中 B4 新增 17）：sumTokens/tokensByTrace/costByTrace（P7 基础 3）+ F-701 换算与 env 默认 + F-702 traceId 归因 + F-703 软阈值（0.8×）+ F-704 超支产 PauseCommand/未超支 null + CostGovernor 组合流程（跨批累计、显式注入、reset、未配硬阈值恒 null）。

## 4. 旁路与安全约束

- **观测全程旁路**：`emit/emitBatch` 永不抛错（span 树校验异常被捕获记入 diagnostics），事件**仍然**进缓冲/落 JSONL（计数权威源不因结构问题丢事件）；不阻塞主流程、不改变流程语义。
- 真实 Langfuse **未接入**：`HttpOtlpExporter` 代码就绪但默认不构造；默认 `MockOtlpExporter`。启用 = 构造参数 `otlpEndpoint` 或 env `DLC_OTLP_ENDPOINT`（+ `DLC_OTLP_AUTH_TOKEN`）。真实服务联调留集成阶段。
- 事件目录：env `DLC_OBS_EVENTS_DIR` 或构造参数 `eventsDir`，默认 `events/`。

## 5. TODO(seams) 与发现的问题

1. ~~`TraceEvent` 无 `spanType` 字段~~ **已关闭（ADR-012 D3，2026-12-12）**：契约 3.4.0 起 `type` 枚举含 `trace`，显式根事件可直接入树（唯一无父 `trace` 事件即为 `tree.root`，无则回退合成根 `${traceId}:root`）；`progress` 不进树，改由 `liveness.ts` 按 seq 停滞判活。
2. ~~`TraceEvent` 无 `projectId`~~ **已关闭（ADR-012 D4）**：`projectId` 已在契约中（可选），`FileJsonlSink` 分区键改为 `projectId + traceId`；无 projectId 的事件落 `_noproject/`（历史事件仍可读）。成本归因仍按 traceId（F-702 未扩维度，见 `src/cost.md`）。
3. **JSONL 权威源的扩容前提**：`readAll` 是全量递归扫描，事件量大到十万级 trace 时需换「月份索引 + 按项目分片并行读」，否则度量看板会拖慢；分区键已就位（D4），属于查询面优化，不影响写入路径。
4. **BHS 提取为 MVP 启发式**：planAdherence（stage 重入，原 Rf）、toolRepetition（stage-end FAILED，原 Rb）、toolHallucination（tool-call error/failed，原 Rh）、stepEfficiency（步数超预估，原 S）、tokenAnomaly（token 超基线，原 T）——真实判定（plan 差异度、文件覆盖检测等）留集成阶段；`computeBhs` 公式本身精确。权重为默认占位（15/20/30/5/2），试点攒数据后校准；下游消费方（如 apps/web 手工同步的 BhsInputs 类型）需按新行业命名人工同步。
5. **OTLP id 转换**：UUID 去横线直用；非 UUID 短 id 用 sha256 截断（确定性，理论碰撞风险，MVP 可接受）。
6. **bufferLimit 自动落盘为 fire-and-forget**：`sink.append` 失败会把事件放回缓冲并记 persistenceFailures；同 trace 并发自动落盘存在理论重复追加窗口（append-only 幂等性由集成阶段与 at-least-once 语义对齐）。
7. **OTLP 导出时机**：只在 `flush()` 批量导出（Activity 后置）；自动落盘不触发导出。D7 的失败重传只在后续 `flush()` 时发生，进程若在两次 flush 之间被杀，未上报事件仍可从 JSONL 回放补导（事实源不丢）。

## 6. 验证结果（本包）

- `pnpm --dir packages/observability test` → 6 files / 69 tests passed ✅（52 原有 + 17 B4 新增）
- `pnpm --dir packages/observability lint` → 0 error ✅
- `pnpm --dir packages/observability build` → tsc 通过 ✅
- `pnpm exec turbo run build test lint --filter=@dlc/observability` → 5/5 ✅

## 7. 根管线状态（集成门禁，非本包问题）

根 `pnpm build` → 10/10 ✅；根 `pnpm lint` → 10/10 ✅。
根 `pnpm test` 当前**变红**（与本包改动无依赖关系，均来自并发 agent 的在途改动）：
- `@dlc/contracts#test`：`tests/architecture-check.test.ts` AT-1 用例失败 —— 工作区中 `architecture-check.ts`/`eslint.config.js` 已被并发 agent 修改（api/worker 加入 contracts-internal 白名单），而 S0-4 自检 fixture 仍断言 `packages/api/src/cmd.ts` 导入 contracts-internal 必须被捕获 → 断言失效。该测试只扫描 tmpdir fixture，不涉及本包。
- `@dlc/orc-flow#test`：`tests/state-machine.test.ts` 失败（P1 进行中，REPORT 基线已有）。

## 8. 遗留

- 真实 Langfuse OTLP 联调（HttpOtlpExporter 已验证 207/errors 语义，服务接入留集成阶段）。
- **成本暂停命令（F-704）只产出不执行**：本包 `checkHardThreshold`/`CostGovernor` 已产出 `PauseCommand`（观测旁路），但**执行**（把命令交给 orc-flow `applyPause` 状态守卫 + 通知人）属集成阶段职责；单任务级熔断（F-603）同理留集成阶段。单位成本为占位常量，真实模型定价留集成阶段注入。
- Skill 健康趋势分（Trend = slope×0.4 + …）为长期指标，不在本 P7 范围。
