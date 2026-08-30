/**
 * executionConsumer — 阶段执行体 seam 的 Consumer（插件）。
 *
 * 通过静态元数据 `inject: ['execution']` 声明依赖：fiber 等 `ctx.execution` 可用才启动。
 * 启动时打印 `ctx.execution.providerName()` 并调一次 `health()`（快、不起 OpenHands 长任务），
 * 证明「Provider 注册 → Consumer inject → 调用成功」的闭环。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'

export interface ExecutionConsumerConfig {
  /** 预留：验证调用使用的阶段 id（真实执行走 health，不触发长任务）。 */
  stage?: string
}

export const executionConsumer: Plugin.Object<ExecutionConsumerConfig> = {
  name: 'execution-consumer',
  inject: ['execution'],
  async apply(ctx: Context, config: ExecutionConsumerConfig = {}) {
    const execution = ctx.execution
    console.log(`[execution-consumer] ctx.execution provider: ${execution.providerName()}`)
    if (config.stage) console.log(`[execution-consumer] (stage=${config.stage})`)
    const health = await execution.health()
    console.log(`[execution-consumer] health -> ${JSON.stringify(health)}`)
  },
}

export default executionConsumer
