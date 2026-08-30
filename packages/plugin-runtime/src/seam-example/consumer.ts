/**
 * executionConsumer — seam 三件套之三：Consumer（插件）。
 *
 * 通过静态元数据 `inject: ['execution']` 声明依赖：fiber 会等到 `ctx.execution`
 * 可用（Provider 注册完成）才启动。启动时打印服务可用性并实际调用一次 runStage，
 * 证明「Provider 注册 → Consumer inject → 调用成功」的闭环。
 *
 * `config` 来自 loader entry 的 config（demo patch 中注入，含一个 `!!js` 表达式）。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'

export interface ExecutionConsumerConfig {
  greeting?: string
  label?: string
  stage?: string
}

export const executionConsumer: Plugin.Object<ExecutionConsumerConfig> = {
  name: 'execution-consumer',
  inject: ['execution'],
  async apply(ctx: Context, config: ExecutionConsumerConfig = {}) {
    const execution = ctx.execution
    console.log(`[execution-consumer] ctx.execution available: ${typeof execution.runStage} (${execution.name})`)
    console.log(`[execution-consumer] config: greeting=${config.greeting ?? ''} label=${config.label ?? ''}`)
    const result = await execution.runStage({
      stage: config.stage ?? 'requirements',
      input: { demo: true, source: 'demo.cordis.patch.yml' },
    })
    console.log(`[execution-consumer] runStage -> ${JSON.stringify(result)}`)
  },
}

export default executionConsumer
