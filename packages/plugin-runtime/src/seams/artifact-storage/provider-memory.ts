/**
 * MemoryArtifactStorage — 产物存储 seam 的 Provider（实现类）之一：纯内存 Map。
 *
 * seam 三件套之二：作为插件加载（loader entry `name: '../src/seams/artifact-storage/provider-memory.ts'`），
 * cordis 识别 Service 子类，`super(ctx, 'artifactStorage')` 在 fiber 激活时注册
 * `ctx.artifactStorage`，fiber 卸载时自动撤销 —— 「加载即注册、卸载即撤销」的可逆副作用。
 *
 * 进程内 Map 存储，put/resolve 均确定性、无副作用；换持久化实现见
 * config/artifact-storage.cordis.patch.yml（换成 provider-file.ts）。
 */
import { ArtifactStorageRuntime } from './definition.js'

export class MemoryArtifactStorage extends ArtifactStorageRuntime {
  private readonly store = new Map<string, string>()

  override provider(): string {
    return 'memory'
  }

  override async put(artifact: { artifactId: string; content: string }): Promise<void> {
    this.store.set(artifact.artifactId, artifact.content)
  }

  override async resolve(artifactId: string): Promise<string | undefined> {
    return this.store.get(artifactId)
  }
}

export default MemoryArtifactStorage
