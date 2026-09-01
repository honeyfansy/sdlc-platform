/**
 * aiCapabilityConsumer — AI 能力总线 seam 三件套之三：Consumer（插件）。
 *
 * 通过静态元数据 `inject: ['aiCapabilities']` 声明依赖：fiber 会等到
 * `ctx.aiCapabilities` 可用（Provider 注册完成）才启动。apply 里调用两条总线能力
 * （contradiction-detection 对应 Requirements 阶段的矛盾检测、adr-autofill 对应
 * Documentation 阶段的 ADR 自动填充），证明「Provider 注册 → Consumer inject →
 * 调用成功」的闭环。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'

export const aiCapabilityConsumer: Plugin.Object = {
  name: 'ai-capability-consumer',
  inject: ['aiCapabilities'],
  async apply(ctx: Context) {
    await ctx.aiCapabilities.run('contradiction-detection', { stageId: 'requirement' })
    await ctx.aiCapabilities.run('adr-autofill', { stageId: 'architecture' })
    console.log('[ai-capability-consumer] ok')
  },
}

export default aiCapabilityConsumer
