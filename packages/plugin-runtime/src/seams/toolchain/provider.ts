/**
 * DefaultToolchainRuntime — 第三层企业工具链 seam 的 Provider（默认实现）。
 *
 * 内存注册表 + connect/list：预置 5 个连接器（alm / git / cicd / test-management /
 * wiki），对应 SDLC Level 2 图的 Enterprise Toolchain 五族。当前每个连接器都是 stub，
 * connect() 诚实返回 `{ ok: false, detail: '<id> connector is a stub — real
 * integration pending' }` —— 明确标注未接入，绝不假装成功。
 *
 * Provider 插件 name='default-toolchain'（cordis fiber 显示名，也是 patch 组合层的
 * 可读标识）。加载即注册 ctx.toolchain，fiber 卸载自动撤销（可逆副作用）。
 *
 * 后续真实接入路径：见任务遗留问题 —— 每个连接器各自独立 Provider 化（独立包/插件，
 * 各自实现 ToolConnector 并 register 到同一 ctx.toolchain seam），或在本 Provider 内
 * 把对应 stub 替换为真实企业系统 SDK 调用。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'
import { ToolchainRuntime, type ToolConnector } from './definition.js'

/** Enterprise Toolchain 五族（SDLC Level 2 图）。 */
const TOOLCHAIN_IDS = ['alm', 'git', 'cicd', 'test-management', 'wiki'] as const

/** stub 连接器工厂：诚实标注未接入，不假装成功。 */
function stubConnector(id: string): ToolConnector {
  return {
    id,
    async connect() {
      return { ok: false, detail: `${id} connector is a stub — real integration pending` }
    },
  }
}

/** 默认 Provider 实现：内存注册表 + connect/list。 */
export class DefaultToolchainRuntime extends ToolchainRuntime {
  private readonly connectors = new Map<string, ToolConnector>()

  constructor(ctx: Context) {
    super(ctx)
    for (const id of TOOLCHAIN_IDS) {
      this.register(stubConnector(id))
    }
  }

  override register(conn: ToolConnector): void {
    this.connectors.set(conn.id, conn)
  }

  override async connect(id: string): Promise<{ ok: boolean; detail: string }> {
    const connector = this.connectors.get(id)
    if (connector === undefined) {
      return { ok: false, detail: `unknown connector: ${id}` }
    }
    return connector.connect()
  }

  override list(): string[] {
    return [...this.connectors.keys()]
  }
}

/** Provider 插件：name='default-toolchain'，加载即注册 ctx.toolchain。 */
const defaultToolchainProvider: Plugin.Object = {
  name: 'default-toolchain',
  apply(ctx: Context) {
    // 构造即注册（super(ctx, 'toolchain') 的副作用）；不返回实例，
    // 避免 cordis 把对象返回值当作 disposable 收集。
    new DefaultToolchainRuntime(ctx)
  },
}

export default defaultToolchainProvider
