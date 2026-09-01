/**
 * gateL3Consumer — gate-l3 seam 的 Consumer（插件）。
 *
 * 通过静态元数据 `inject: ['gateL3']` 声明依赖：fiber 会等到 `ctx.gateL3`
 * 可用（Provider 注册完成）才启动。启动时打印 `ctx.gateL3.providerName()` 并对
 * arch 阶段的产物做一次 L3 评估并打印结果，证明「Provider 注册 → Consumer inject →
 * evaluate 成功」的闭环。
 *
 * 输入按 @dlc/orc-gate 的 L3EvaluationInput 契约构造（旧简化形状
 * `{ stageId, artifacts?: string[] }` 已删除）：MockEvaluator 实际读取
 * artifacts / basedOn / stageInputs，故补齐这三个字段；projectId / traceId /
 * evaluatorRef 为上下文字段给最小占位值。若未来只关心局部字段，可省略后用
 * `as L3EvaluationInput` 兜底。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'
import type { ArtifactRef } from '@dlc/contracts'
import type { L3EvaluationInput } from '@dlc/orc-gate'

export const gateL3Consumer: Plugin.Object = {
  name: 'gate-l3-consumer',
  inject: ['gateL3'],
  async apply(ctx: Context) {
    const gateL3 = ctx.gateL3
    console.log(`[gate-l3-consumer] ctx.gateL3 provider: ${gateL3.providerName()}`)
    const input = buildDemoInput()
    const evaluation = await gateL3.evaluate(input)
    console.log(`[gate-l3-consumer] evaluate -> ${JSON.stringify(evaluation)}`)
  },
}

/** 构造最小 L3EvaluationInput：1 个 architecture 产物（based_on 已登记、stageInputs 空）→ 确定性高分。 */
function buildDemoInput(): L3EvaluationInput {
  const design: ArtifactRef = {
    artifactId: 'design.md',
    type: 'arch-doc',
    stage: 'architecture',
    version: 'v1',
    uri: 'artifacts/architecture/design.md',
    checksum: 'sha256-demo-design',
    metaHeader: {
      type: 'arch-doc',
      stage: 'architecture',
      generated_at: new Date().toISOString(),
      contractVersion: 'v1',
      based_on: { 'req.md': 'v1' },
    },
  }
  return {
    evaluatorRef: 'gate-l3/mock-l3',
    artifacts: [design],
    basedOn: { 'req.md': 'v1' },
    stageInputs: [],
    projectId: 'demo-project',
    stageId: 'architecture',
    traceId: 'demo-trace-0001',
  }
}

export default gateL3Consumer
