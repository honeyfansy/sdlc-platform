/**
 * ExecutionRuntime — 阶段执行体 seam 的 Definition（抽象 Service 子类）。
 *
 * seam 三件套之一：Definition 只声明 `ctx.execution` 的接口契约，不携带任何实现。
 * Provider（实现类，见 provider-mock.ts / provider-openhands-stub.ts）加载即注册
 * `ctx.execution`；Consumer（consumer.ts）通过 `inject: ['execution']` 依赖就绪后
 * 使用它。替换 Provider = patch 里换一行 name，Definition 与 Consumer 零改动。
 *
 * 与 seam-example 的差异（本文件是「更完整」的正式版）：
 *  - `providerName(): string`：Provider 自报标识（mock / openhands-stub），用于日志与可追溯性。
 *    注：规格原写 `name(): string`，但 vendored cordis 的 `Service` 基类已声明并赋值
 *    `name: string`（`super(ctx,'execution')` 时 `this.name='execution'`），同名方法在
 *    运行期被自有属性遮蔽（`execution.name` 是字符串而非函数）、类型期触发 TS2416，
 *    故改为 `providerName()` —— 语义与规格一致，仅规避基类属性冲突（见遗留问题）。
 *  - `runStage` 收敛为强类型载荷 `{ stageId, stageContext? }` 与强类型结果
 *    `{ ok, provider, artifacts? }`，Consumer 不再需要与实现耦合的鸭子类型。
 *
 * 对应 DSH 的 `packages/subprocess/subprocess/src/index.ts` 形态：
 * `export abstract class SubprocessRuntime extends Service { constructor(ctx){ super(ctx,'subprocess') } ... }`
 */
import { Context, Service } from '@deepseek-ai/cordis'

/** 类型化 `ctx.execution` 访问（TS 声明合并）。 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    execution: ExecutionRuntime
  }
}

/** 一次阶段执行调用的载荷。`stageId` 命名 SDLC 阶段（requirements/architecture/
 * development/testing/documentation/prepare 等），`stageContext` 为该阶段的入参。 */
export interface RunStageRequest {
  stageId: string
  stageContext?: unknown
}

/** 阶段执行结果。`artifacts` 为产出的文件/对象相对路径列表（可追溯性契约）。 */
export interface RunStageResult {
  ok: boolean
  provider: string
  artifacts?: string[]
}

/** ExecutionRuntime seam 的实现契约。 */
export abstract class ExecutionRuntime extends Service {
  constructor(ctx: Context) {
    super(ctx, 'execution')
  }

  /**
   * Provider 自报标识（如 'mock' / 'openhands-stub'）。
   * 实现方必须返回与 runStage 结果中 `provider` 一致的值。
   * （规格原为 `name()`，与 `Service.name: string` 属性冲突，见文件头注释。）
   */
  abstract providerName(): string

  /**
   * 执行一个阶段。实现方决定确定性、副作用与返回结构；
   * 契约只要求 resolve 一个可观测的结果（reject = 阶段失败）。
   */
  abstract runStage(stage: { stageId: string; stageContext?: unknown }): Promise<{ ok: boolean; provider: string; artifacts?: string[] }>
}
