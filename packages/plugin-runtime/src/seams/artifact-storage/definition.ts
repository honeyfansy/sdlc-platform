/**
 * ArtifactStorageRuntime — 产物存储 seam 的 Definition（抽象 Service 子类）。
 *
 * seam 三件套之一：Definition 只声明 `ctx.artifactStorage` 的接口契约，不携带任何实现。
 * Provider（实现类，见 provider-memory.ts / provider-file.ts）加载即注册
 * `ctx.artifactStorage`；Consumer（consumer.ts）通过 `inject: ['artifactStorage']`
 * 依赖就绪后使用它。替换 Provider = patch 里换一行 name，Definition 与 Consumer 零改动
 * （见 config/artifact-storage.cordis.patch.yml 的换 Provider 注释）。
 *
 * 命名说明：Provider 自报标识用 `provider(): string` 而不是规格里的 `name(): string`——
 * vendored cordis 的 `Service` 基类已声明 `public name!: string` 字段，且构造时
 * `self.name = name`（`super(ctx,'artifactStorage')` 把服务名写入实例自有属性）。子类
 * 再声明同名 `name()` 方法会：类型期触发 TS2416/TS2425（`() => string` 不可赋值给
 * `string`）、运行期被自有属性遮蔽（`ctx.artifactStorage.name` 是字符串 'artifactStorage'
 * 而非函数，调用即 TypeError）。`Service.name` 字段保留为服务注册名，语义与规格一致，
 * 仅换名规避基类冲突（见遗留问题）。
 *
 * 对应 DSH 的 `packages/subprocess/subprocess/src/index.ts` 形态：
 * `export abstract class SubprocessRuntime extends Service { constructor(ctx){ super(ctx,'subprocess') } ... }`
 */
import { Context, Service } from '@deepseek-ai/cordis'

/** 类型化 `ctx.artifactStorage` 访问（TS 声明合并）。 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    artifactStorage: ArtifactStorageRuntime
  }
}

/** 一次产物写入的载荷：`artifactId` 唯一标识 + `content` 内容字符串。 */
export interface Artifact {
  artifactId: string
  content: string
}

/** ArtifactStorageRuntime seam 的实现契约。 */
export abstract class ArtifactStorageRuntime extends Service {
  constructor(ctx: Context) {
    super(ctx, 'artifactStorage')
  }

  /** 返回当前 Provider 的实现标识（memory / file），用于日志与可追溯性。 */
  abstract provider(): string

  /** 写入一个产物；实现方决定存储介质与落盘位置。 */
  abstract put(artifact: Artifact): Promise<void>

  /** 按 artifactId 读取产物内容；不存在时 resolve undefined。 */
  abstract resolve(artifactId: string): Promise<string | undefined>
}
