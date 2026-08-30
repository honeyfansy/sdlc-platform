/**
 * ArtifactStoreRuntime — 产物存储 seam 的真实 Provider（@dlc/orc-artifact 的 ArtifactStoreImpl）。
 *
 * 这是「真实切换」的一刀（对照 execution seam 的 provider-openhands.ts）：把真实产物契约库
 * （@dlc/orc-artifact 的 ArtifactStoreImpl）接成 ArtifactStorageRuntime 的 Provider。
 * ArtifactStoreImpl 本身实现 @dlc/contracts-internal 的 ArtifactStore 接缝
 * （put / resolve / head / delete），与 Definition 契约一一对应，Provider 只做薄委托。
 *
 * 接线形态（Claim Check：内容走 StorageBackend，元数据走 ArtifactMetadataStore）：
 *   - 默认（本文件）：`new ArtifactStoreImpl(new InMemoryStorage())` —— 纯内存真实实现，
 *     元数据缺省 InMemoryArtifactMetadataStore，进程内生效（boot 闭环验证用）。
 *   - 真实 DB 元数据（后续切换）：`new ArtifactStoreImpl(new InMemoryStorage(),
 *     new PostgresArtifactMetadataStore(pool))` —— 注入 PostgresArtifactMetadataStore 即
 *     持久化（重启不丢；pool 由组合根注入，本 Provider 不负责 close）。
 *   - 内容落盘：把 InMemoryStorage 换成 FileSystemStorage(rootDir) 即可
 *     （见 @dlc/orc-artifact 的 storage.ts）。
 *
 * 换 Provider = patch 里把 artifact-storage-provider 的 name 换成 provider-memory.ts /
 * provider-file.ts（旧 stub 对照）或本文件 —— Consumer / Definition / 编排层零改动。
 */
import type { ArtifactRef } from '@dlc/contracts'
import type { ArtifactHeadResult, ArtifactPutInput, ArtifactResolveResult } from '@dlc/contracts-internal'
import { ArtifactStoreImpl, InMemoryStorage } from '@dlc/orc-artifact'
import { ArtifactStorageRuntime } from './definition.js'

export class ArtifactStoreRuntime extends ArtifactStorageRuntime {
  private readonly store: ArtifactStoreImpl

  constructor(ctx: import('@deepseek-ai/cordis').Context) {
    super(ctx)
    // 纯内存真实实现（元数据缺省 InMemoryArtifactMetadataStore，进程内生效）。
    // 真实 DB 元数据：new ArtifactStoreImpl(new InMemoryStorage(), new PostgresArtifactMetadataStore(pool))
    this.store = new ArtifactStoreImpl(new InMemoryStorage())
  }

  override providerName(): string {
    return 'artifact-store'
  }

  override put(input: ArtifactPutInput): Promise<ArtifactRef> {
    return this.store.put(input)
  }

  override resolve(ref: ArtifactRef): Promise<ArtifactResolveResult> {
    return this.store.resolve(ref)
  }

  override head(ref: ArtifactRef): Promise<ArtifactHeadResult> {
    return this.store.head(ref)
  }

  override delete(ref: ArtifactRef): Promise<void> {
    return this.store.delete(ref)
  }
}

export default ArtifactStoreRuntime
