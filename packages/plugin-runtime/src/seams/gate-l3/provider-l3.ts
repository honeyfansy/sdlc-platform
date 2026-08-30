/**
 * MockL3GateEvaluator — 门禁 L3 评估器 seam 的真实 Provider（包装 @dlc/orc-gate 的 MockEvaluator）。
 *
 * 这是「真实切换」的一刀：把 @dlc/orc-gate 的 L3 评估器（MockEvaluator —— 确定性实现，
 * 同一输入 → 同一输出，按基于解释规则打分）接成 GateL3Evaluator 的 Provider。
 * 真实 LLM 评估待后续接（届时替换为真实评估器或 provider-llm-stub 的 LLM 形态）。
 *
 * 作为插件加载（patch 里 `name: '../src/seams/gate-l3/provider-l3.ts'`）：
 * cordis 识别 Service 子类，`super(ctx, 'gateL3')` 在 fiber 激活时注册 `ctx.gateL3`，
 * fiber 卸载时自动撤销 —— 「加载即注册、卸载即撤销」的可逆副作用。
 *
 * 换 Provider = patch 里把 gate-l3-provider 的 name 换成 provider-mock.ts /
 * provider-llm-stub.ts —— Consumer / Definition / 编排层零改动。
 */
import { MockEvaluator } from '@dlc/orc-gate'
import type { L3Evaluation, L3EvaluationInput } from '@dlc/orc-gate'
import { GateL3Evaluator } from './definition.js'

export class MockL3GateEvaluator extends GateL3Evaluator {
  private readonly evaluator: MockEvaluator

  constructor(ctx: import('@deepseek-ai/cordis').Context) {
    super(ctx)
    this.evaluator = new MockEvaluator()
  }

  override providerName(): string {
    return 'mock-l3'
  }

  override evaluate(input: L3EvaluationInput): Promise<L3Evaluation> {
    return this.evaluator.evaluate(input)
  }
}

export default MockL3GateEvaluator
