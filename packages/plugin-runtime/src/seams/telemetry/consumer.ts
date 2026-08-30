/**
 * telemetryConsumer — telemetry seam 三件套之三：Consumer（插件）。
 *
 * 通过静态元数据 `inject: ['telemetry']` 声明依赖：fiber 会等到 `ctx.telemetry`
 * 可用（Provider 注册完成）才启动。启动时上报一条 stage-end 观测事件（traceId
 * 'telemetry-demo'，契约 TraceEvent 形状）、冲刷一次（真实 Provider 会把缓冲落盘
 * events/），并打印当前 Provider 标识（providerName()），证明「Provider 注册 →
 * Consumer inject → 调用成功」的闭环。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'

export const telemetryConsumer: Plugin.Object = {
  name: 'telemetry-consumer',
  inject: ['telemetry'],
  async apply(ctx: Context) {
    await ctx.telemetry.emit({
      type: 'stage-end',
      traceId: 'telemetry-demo',
      spanId: 'telemetry-demo:1',
      timestamp: new Date().toISOString(),
    })
    await ctx.telemetry.flush()
    console.log(`[telemetry-consumer] provider= ${ctx.telemetry.providerName()}`)
  },
}

export default telemetryConsumer
