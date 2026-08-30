/**
 * executionConsumer — 阶段执行体 seam 的 Consumer（插件）。
 *
 * 通过静态元数据 `inject: ['execution']` 声明依赖：fiber 会等到 `ctx.execution`
 * 可用（Provider 注册完成）才启动。启动时打印 `ctx.execution.providerName()`
 * （Provider 自报标识）并对 'prepare' 阶段实际调用一次 runStage，证明
 * 「Provider 注册 → Consumer inject → 调用成功」的闭环。
 *
 * `config` 来自 loader entry 的 config（execution.cordis.patch.yml 中注入）。
 *
 * 注：规格原为打印 `ctx.execution.name()`，因 `Service.name` 属性冲突改用
 * `providerName()`（见 definition.ts 文件头注释）。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'

export interface ExecutionConsumerConfig {
  /** 验证调用使用的阶段 id。 */
  stage?: string
}

export const executionConsumer: Plugin.Object<ExecutionConsumerConfig> = {
  name: 'execution-consumer',
  inject: ['execution'],
  async apply(ctx: Context, config: ExecutionConsumerConfig = {}) {
    const execution = ctx.execution
    console.log(`[execution-consumer] ctx.execution provider: ${execution.providerName()}`)
    const stage = { stageId: config.stage ?? 'prepare' }
    const result = await execution.runStage(stage)
    console.log(`[execution-consumer] runStage(${stage.stageId}) -> ${JSON.stringify(result)}`)
  },
}

export default executionConsumer
