/**
 * toolchainConsumer — 第三层企业工具链 seam 的 Consumer（插件）。
 *
 * 通过静态元数据 `inject: ['toolchain']` 声明依赖：fiber 会等到 `ctx.toolchain`
 * 可用（Provider 注册完成）才启动。启动时列出注册表并实际 connect 一次 git，
 * 证明「Provider 注册 → Consumer inject → connect」闭环；stub 连接器诚实返回
 * `{ ok: false }`，Consumer 原样打印，不掩盖未接入状态。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'

export const toolchainConsumer: Plugin.Object = {
  name: 'toolchain-consumer',
  inject: ['toolchain'],
  async apply(ctx: Context) {
    console.log('[toolchain-consumer] connectors=', ctx.toolchain.list())
    const result = await ctx.toolchain.connect('git')
    console.log(`[toolchain-consumer] connect('git') -> ${JSON.stringify(result)}`)
  },
}

export default toolchainConsumer
