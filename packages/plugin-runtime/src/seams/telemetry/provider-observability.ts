/**
 * ObservabilityTelemetryRuntime — telemetry seam 的真实 Provider（@dlc/observability）。
 *
 * 这是 telemetry seam 的真实切换：把现有真实观测实现（@dlc/observability 的
 * ObservabilityImpl）接成 TelemetryRuntime 的 Provider。ObservabilityImpl 默认构造
 * `new ObservabilityImpl({})`：sink = FileJsonlSink（events 目录 = env DLC_OBS_EVENTS_DIR
 * ?? 'events'），exporter 读 env DLC_OTLP_ENDPOINT，设置了才启用 HttpOtlpExporter
 * （否则 MockOtlpExporter，不起网络）——与 @dlc/api 组合根同源。
 *
 * 换 Provider = patch 里把 telemetry-provider 的 name 换成对照实现
 * （provider-file-jsonl.ts / provider-otlp-stub.ts）即可 —— Consumer / Definition /
 * 编排层零改动。
 */
import type { TraceEvent } from '@dlc/contracts'
import type { TraceSummary } from '@dlc/contracts-internal'
import { ObservabilityImpl } from '@dlc/observability'
import { TelemetryRuntime } from './definition.js'

export class ObservabilityTelemetryRuntime extends TelemetryRuntime {
  private readonly impl: ObservabilityImpl

  constructor(ctx: import('@deepseek-ai/cordis').Context) {
    super(ctx)
    this.impl = new ObservabilityImpl({})
  }

  override providerName(): string {
    return 'observability'
  }

  override emit(event: TraceEvent): Promise<void> {
    return this.impl.emit(event)
  }

  override emitBatch(events: TraceEvent[]): Promise<void> {
    return this.impl.emitBatch(events)
  }

  override summarize(traceId: string): Promise<TraceSummary> {
    return this.impl.summarize(traceId)
  }

  override flush(): Promise<void> {
    return this.impl.flush()
  }
}

export default ObservabilityTelemetryRuntime
