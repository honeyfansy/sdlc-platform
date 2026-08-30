/**
 * artifactStorageConsumer — 产物存储 seam 的 Consumer（插件）。
 *
 * 通过静态元数据 `inject: ['artifactStorage']` 声明依赖：fiber 会等到
 * `ctx.artifactStorage` 可用（Provider 注册完成）才启动。启动时跑一遍
 * put → head → resolve 闭环并打印 Provider 标识：
 *   - put：按最小 ArtifactRef 写入内容（'hello'），返回带实算 checksum/uri 的 ref；
 *   - head：按 artifactId 查元数据（exists/checksum/version），不取内容；
 *   - resolve：按 put 返回的 ref 取回内容（checksum 校验一致才返回）。
 * 证明「Provider 注册 → Consumer inject → put/head/resolve 调用成功」的闭环
 * （与 Provider 实现无关，可换 Provider 复验）。
 *
 * 注意：resolve 必须用 put 返回的 ref —— 其 checksum 为实算 sha256；若用构造的
 * demoRef（checksum:'abc' 占位）去 resolve，ArtifactStoreImpl 会抛 ArtifactChecksumError。
 *
 * apply 用 async：cordis fiber 的 `_execute` 会 await 回调返回值（Promise.resolve(result)），
 * 返回值若是 disposer 也照常收集（fiber dispose 时执行），async apply 与同步 disposer
 * 形态兼容。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'
import type { ArtifactRef } from '@dlc/contracts'

/** 最小 ArtifactRef（required 字段以 @dlc/contracts 为准，用 `as ArtifactRef` 兜底）。 */
const demoRef = {
  artifactId: 'demo',
  type: 'doc',
  stage: 'prepare',
  version: 'v1',
  uri: 'docs/demo.md',
  checksum: 'abc',
  producedBy: 'consumer-demo',
  metaHeader: {},
} as ArtifactRef

export const artifactStorageConsumer: Plugin.Object<object> = {
  name: 'artifact-storage-consumer',
  inject: ['artifactStorage'],
  async apply(ctx: Context) {
    const storage = ctx.artifactStorage
    const putRef = await storage.put({ ref: demoRef, content: 'hello' })
    console.log(`[artifact-storage-consumer] put -> ${JSON.stringify(putRef)}`)
    console.log(`[artifact-storage-consumer] head -> ${JSON.stringify(await storage.head(demoRef))}`)
    console.log(`[artifact-storage-consumer] resolve -> ${JSON.stringify(await storage.resolve(putRef))}`)
    console.log(`[artifact-storage-consumer] provider -> ${storage.providerName()}`)
  },
}

export default artifactStorageConsumer
