/**
 * ArtifactStorageRuntime — 产物存储 seam 的 Definition（抽象 Service 子类）。
 *
 * seam 三件套之一：Definition 只声明 `ctx.artifactStorage` 的接口契约，不携带任何实现。
 * Provider（实现类，见 provider-artifact-store.ts，旧 stub 对照 provider-memory.ts /
 * provider-file.ts）加载即注册 `ctx.artifactStorage`；Consumer（consumer.ts）通过
 * `inject: ['artifactStorage']` 依赖就绪后使用它。替换 Provider = patch 里换一行 name，
 * Definition 与 Consumer 零改动。
 *
 * 契约对齐 @dlc/contracts-internal 的 ArtifactStore 接缝（put / resolve / head / delete），
 * 使真实产物契约库（@dlc/orc-artifact 的 ArtifactStoreImpl，本身即实现该接缝）可直接
 * 作为 Provider 接入，无需二次适配 —— 与 execution seam 对齐 ToolExecutor 同套路。
 *
 * `providerName(): string`：Provider 自报标识（如 'artifact-store' / 'memory' / 'file'），
 * 用于日志与可追溯性。
 *   注：不能叫 `name()` —— vendored cordis 的 `Service` 基类已声明并赋值 `name: string`
 *   （`super(ctx,'artifactStorage')` 时 `this.name='artifactStorage'`），同名方法运行期被
 *   自有属性遮蔽、类型期触发 TS2416，故用 `providerName()`（语义一致，仅规避基类属性冲突）。
 */
import { Context, Service } from '@deepseek-ai/cordis'
import type { ArtifactRef } from '@dlc/contracts'
import type { ArtifactHeadResult, ArtifactPutInput, ArtifactResolveResult } from '@dlc/contracts-internal'

/** 类型化 `ctx.artifactStorage` 访问（TS 声明合并）。 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    artifactStorage: ArtifactStorageRuntime
  }
}

/** ArtifactStorageRuntime seam 的实现契约（与 @dlc/contracts-internal 的 ArtifactStore 对齐）。 */
export abstract class ArtifactStorageRuntime extends Service {
  constructor(ctx: Context) {
    super(ctx, 'artifactStorage')
  }

  /** Provider 自报标识（如 'artifact-store'），实现方必须与行为一致。 */
  abstract providerName(): string

  /** 幂等覆盖写（活动级 at-least-once 配套）：checksum 一致不重写，变化则版本递增。 */
  abstract put(input: ArtifactPutInput): Promise<ArtifactRef>

  /** 按引用取回内容（checksum 校验一致才返回）。 */
  abstract resolve(ref: ArtifactRef): Promise<ArtifactResolveResult>

  /** 只查元数据（exists/checksum/version），不取内容。 */
  abstract head(ref: ArtifactRef): Promise<ArtifactHeadResult>

  /** 按引用删除产物（不存在则静默成功，幂等）。 */
  abstract delete(ref: ArtifactRef): Promise<void>
}
