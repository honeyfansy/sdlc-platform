/**
 * ExecutionRuntime — 第一个可替换 seam 的 Definition（抽象 Service 子类）。
 *
 * seam 三件套之一：Definition 只声明 `ctx.execution` 的接口契约，不携带任何实现。
 * Provider（实现类）加载即注册 `ctx.execution`；Consumer 通过 `inject: ['execution']`
 * 依赖就绪后使用它。替换 Provider 即可替换整个执行能力，无需改动 Definition 与 Consumer。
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

/**
 * 一次 stage 执行调用的载荷。`stage` 命名 SDLC 阶段（requirements/architecture/
 * development/testing/documentation），`input` 为该阶段的入参。
 */
export interface StageContext {
  stage: string
  input: unknown
}

/** ExecutionRuntime seam 的实现契约。 */
export abstract class ExecutionRuntime extends Service {
  constructor(ctx: Context) {
    super(ctx, 'execution')
  }

  /**
   * 执行一个阶段。实现方决定确定性、副作用与返回结构；
   * 契约只要求 resolve 一个可观测的结果（reject = 阶段失败）。
   */
  abstract runStage(ctx: unknown): Promise<unknown>
}
