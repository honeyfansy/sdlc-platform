/**
 * flowEngineConsumer — 编排层装配的 Consumer（验证 FlowEngine 经 ctx 装配 + 跑通流程）。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'

export const flowEngineConsumer: Plugin.Object = {
  name: 'flow-engine-consumer',
  inject: ['flowEngine'],
  async apply(ctx: Context) {
    const flowEngine = ctx.flowEngine
    const result = await flowEngine.start({ projectId: 'plugin-demo' })
    const pipeline = flowEngine.getPipeline('plugin-demo')
    console.log(`[flow-engine-consumer] started: ${result.workflowId}`)
    console.log(`[flow-engine-consumer] stages: ${Object.keys(pipeline.stages).join(' → ')}`)
  },
}

export default flowEngineConsumer
