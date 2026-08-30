/**
 * OtlpTelemetryRuntime — telemetry seam 的第二个 Provider（stub）。
 *
 * 只 console.log，不真正上报；provider 标识 'otlp-stub'。
 *
 * 真实 Langfuse OTLP 上报放阶段 2：届时在此实现 OTLP 导出（或换成真实 Provider），
 * Definition 与 Consumer 无需任何改动 —— 这正是可替换 seam 的意义。
 */
import { TelemetryRuntime, type TelemetryEvent } from './definition.js'

export class OtlpTelemetryRuntime extends TelemetryRuntime {
  override provider(): string {
    return 'otlp-stub'
  }

  override async emit(event: TelemetryEvent): Promise<void> {
    console.log(`[otlp-stub] emit ${JSON.stringify(event)}`)
  }

  override async flush(): Promise<void> {
    console.log('[otlp-stub] flush (no-op；真实 Langfuse OTLP 上报放阶段 2)')
  }
}

export default OtlpTelemetryRuntime
