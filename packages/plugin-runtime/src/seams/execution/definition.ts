/**
 * ExecutionRuntime — 阶段执行体 seam 的 Definition（抽象 Service 子类）。
 *
 * seam 三件套之一：Definition 只声明 `ctx.execution` 的接口契约，不携带任何实现。
 * Provider（实现类，见 provider-mock.ts / provider-openhands.ts）加载即注册
 * `ctx.execution`；Consumer（consumer.ts）通过 `inject: ['execution']` 依赖就绪后使用它。
 * 替换 Provider = patch 里换一行 name，Definition 与 Consumer 零改动。
 *
 * 契约对齐 @dlc/contracts-internal 的 ToolExecutor 接缝（executeStage / health），
 * 使现有真实执行体（@dlc/tool-client 的 SidecarHttpClient → sidecar → OpenHands）
 * 可直接作为 Provider 接入，无需二次适配。
 *
 * `providerName(): string`：Provider 自报标识（mock / openhands），用于日志与可追溯性。
 *   注：不能叫 `name()` —— vendored cordis 的 `Service` 基类已声明并赋值 `name: string`
 *   （`super(ctx,'execution')` 时 `this.name='execution'`），同名方法运行期被自有属性遮蔽、
 *   类型期触发 TS2416，故用 `providerName()`（语义一致，仅规避基类属性冲突）。
 */
import { Context, Service } from '@deepseek-ai/cordis'
import type { StageConfig, StageContext, StageResult } from '@dlc/contracts'
import type { ToolHealth } from '@dlc/contracts-internal'

/** 类型化 `ctx.execution` 访问（TS 声明合并）。 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    execution: ExecutionRuntime
  }
}

/** ExecutionRuntime seam 的实现契约（与 ToolExecutor 对齐）。 */
export abstract class ExecutionRuntime extends Service {
  constructor(ctx: Context) {
    super(ctx, 'execution')
  }

  /** Provider 自报标识（如 'mock' / 'openhands'），实现方必须与行为一致。 */
  abstract providerName(): string

  /** 执行一个阶段 = 一次边车 Conversation run（POST /v1/stages/run）。 */
  abstract executeStage(stage: StageContext, config: StageConfig): Promise<StageResult>

  /** 执行体健康检查（GET /v1/health，含 modelTemplate 断言）。 */
  abstract health(): Promise<ToolHealth>
}
