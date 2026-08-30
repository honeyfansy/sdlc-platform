/**
 * TelemetryRuntime — 观测上报 seam 的 Definition（抽象 Service 子类）。
 *
 * seam 三件套之一：Definition 只声明 `ctx.telemetry` 的接口契约，不携带任何实现。
 * Provider（实现类）加载即注册 `ctx.telemetry`；Consumer 通过 `inject: ['telemetry']`
 * 依赖就绪后使用它。替换 Provider = patch 里换一行 name，Definition 与 Consumer 零改动。
 *
 * 契约对齐 @dlc/contracts-internal 的 Observability 接缝（emit / emitBatch / summarize /
 * flush；TraceEvent 来自 @dlc/contracts，TraceSummary 来自 @dlc/contracts-internal），
 * 使现有真实观测实现（@dlc/observability 的 ObservabilityImpl = FileJsonlSink + 按 env
 * DLC_OTLP_ENDPOINT 自动启用的 HttpOtlpExporter）可直接作为 Provider 接入，无需二次适配。
 *
 * 命名说明：Provider 标识用 `providerName()` 而不是 `name()`——vendored cordis 的
 * `Service` 基类已声明并赋值 `name: string`（`super(ctx,'telemetry')` 时 `this.name`
 * 写入实例字段），同名方法会触发类型冲突（TS2416）与运行时遮蔽；`providerName()` 与
 * execution seam 同款。另保留旧命名 `provider()` 作为具体兼容别名（等价 providerName()）：
 * cli.ts 的根上下文断言与两个对照 Provider（provider-file-jsonl.ts / provider-otlp-stub.ts）
 * 仍引用旧命名，它们不在本次切换范围内；新代码一律用 providerName()。
 *
 * 注：旧的自定义 TelemetryEvent 形状已移除（Consumer 改发契约 TraceEvent），
 * 对照 Provider 若被 tsc 全量检查会因引用已删除的类型而报类型错误，但 type import
 * 在运行时被擦除，tsx 直跑不受影响（与仓库其余 mid-migration seam 同态）。
 */
import { Context, Service } from '@deepseek-ai/cordis'
import type { TraceEvent } from '@dlc/contracts'
import type { TraceSummary } from '@dlc/contracts-internal'

/** 类型化 `ctx.telemetry` 访问（TS 声明合并）。 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    telemetry: TelemetryRuntime
  }
}

/** TelemetryRuntime seam 的实现契约（与 Observability 对齐）。 */
export abstract class TelemetryRuntime extends Service {
  constructor(ctx: Context) {
    super(ctx, 'telemetry')
  }

  /** Provider 自报标识（如 'observability' / 'file-jsonl' / 'otlp-stub'），实现方必须与行为一致。 */
  abstract providerName(): string

  /** 旧命名兼容别名（cli.ts 根上下文断言与对照 Provider 仍用），等价 providerName()。 */
  provider(): string {
    return this.providerName()
  }

  /** 上报一条观测事件（span 树节点；旁路实现，reject 不应阻断主流程）。 */
  abstract emit(event: TraceEvent): Promise<void>

  /** 批量上报（Activity 后置实际 OTLP 上报用）。 */
  abstract emitBatch(events: TraceEvent[]): Promise<void>

  /** 计算某 traceId 的观测摘要（事件计数 + traceStoreRef）。 */
  abstract summarize(traceId: string): Promise<TraceSummary>

  /** 冲刷缓冲（进程退出前调用，防事件丢）。 */
  abstract flush(): Promise<void>
}
