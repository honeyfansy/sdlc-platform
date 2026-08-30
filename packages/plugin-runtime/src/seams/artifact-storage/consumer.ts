/**
 * artifactStorageConsumer — 产物存储 seam 的 Consumer（插件）。
 *
 * 通过静态元数据 `inject: ['artifactStorage']` 声明依赖：fiber 会等到
 * `ctx.artifactStorage` 可用（Provider 注册完成）才启动。启动时实际 put + resolve 一次，
 * 打印 resolve 结果与当前 Provider 标识，证明「Provider 注册 → Consumer inject →
 * put/resolve 调用成功」的闭环（与 Provider 实现无关，可换 Provider 复验）。
 *
 * apply 用 async：cordis fiber 的 `_execute` 会 await 回调返回值（Promise.resolve(result)），
 * 返回值若是 disposer 也照常收集（fiber dispose 时执行），async apply 与同步 disposer
 * 形态兼容。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'

export const artifactStorageConsumer: Plugin.Object<object> = {
  name: 'artifact-storage-consumer',
  inject: ['artifactStorage'],
  async apply(ctx: Context) {
    await ctx.artifactStorage.put({ artifactId: 'demo', content: 'hello' })
    console.log(
      `[artifact-storage-consumer] resolve=${await ctx.artifactStorage.resolve('demo')} | provider=${ctx.artifactStorage.provider()}`,
    )
  },
}

export default artifactStorageConsumer
