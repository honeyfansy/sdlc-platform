/**
 * MockGateL3 — gate-l3 seam 的 Provider（实现类），mock 实现。
 *
 * 作为插件加载（patch 里 `name: '../src/seams/gate-l3/provider-mock.ts'`）：
 * cordis 识别 Service 子类，`super(ctx, 'gateL3')` 在 fiber 激活时注册 `ctx.gateL3`，
 * fiber 卸载时自动撤销 —— 「加载即注册、卸载即撤销」的可逆副作用。
 *
 * 返回确定性结果（score=0.5 / risk=low / flagged=false），便于验证 seam 闭环；
 * 换用 LLM 评估时把 patch 的 name 指向 provider-llm-stub.ts 即可。
 */
import { GateL3Evaluator } from './definition.js'

export class MockGateL3 extends GateL3Evaluator {
  override providerName(): string {
    return 'mock-gate-l3'
  }

  override async evaluate(_input: {
    stageId: string
    artifacts?: string[]
  }): Promise<{ score: number; risk: 'low' | 'medium' | 'high'; flagged: boolean }> {
    void _input
    return { score: 0.5, risk: 'low', flagged: false }
  }
}

export default MockGateL3
