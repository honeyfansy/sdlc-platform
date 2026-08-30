/**
 * gateL3Consumer — gate-l3 seam 的 Consumer（插件）。
 *
 * 通过静态元数据 `inject: ['gateL3']` 声明依赖：fiber 会等到 `ctx.gateL3`
 * 可用（Provider 注册完成）才启动。启动时对 arch 阶段的产物做一次 L3 评估并打印，
 * 证明「Provider 注册 → Consumer inject → evaluate 成功」的闭环。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'

export const gateL3Consumer: Plugin.Object = {
  name: 'gate-l3-consumer',
  inject: ['gateL3'],
  apply(ctx: Context) {
    ctx.gateL3
      .evaluate({ stageId: 'arch', artifacts: ['design.md'] })
      .then((result) => console.log('[gate-l3-consumer]', result))
  },
}

export default gateL3Consumer
