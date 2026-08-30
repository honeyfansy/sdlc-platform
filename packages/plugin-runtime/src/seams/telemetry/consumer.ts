/**
 * telemetryConsumer — telemetry seam 三件套之三：Consumer（插件）。
 *
 * 通过静态元数据 `inject: ['telemetry']` 声明依赖：fiber 会等到 `ctx.telemetry`
 * 可用（Provider 注册完成）才启动。启动时上报一条 boot 事件、冲刷一次，并打印
 * 当前 Provider 标识，证明「Provider 注册 → Consumer inject → 调用成功」的闭环。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'

export const telemetryConsumer: Plugin.Object = {
  name: 'telemetry-consumer',
  inject: ['telemetry'],
  async apply(ctx: Context) {
    await ctx.telemetry.emit({ type: 'boot' })
    await ctx.telemetry.flush()
    console.log(`[telemetry-consumer] provider= ${ctx.telemetry.provider()}`)
  },
}

export default telemetryConsumer
