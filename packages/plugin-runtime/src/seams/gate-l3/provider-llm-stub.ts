/**
 * LlmGateL3 — gate-l3 seam 的 Provider（实现类），LLM 评估的 stub。
 *
 * 占位实现：真实 LLM 评估放阶段 2。当前返回固定模拟值
 * （score=0.8 / risk=medium / flagged=true —— 高风险但标记不阻断，符合 L3 语义）。
 * 切换方式：patch 里把 gate-l3-provider 的 name 指向本文件即可。
 */
import { GateL3Evaluator } from './definition.js'

export class LlmGateL3 extends GateL3Evaluator {
  override providerName(): string {
    return 'llm-gate-l3-stub'
  }

  override async evaluate(_input: {
    stageId: string
    artifacts?: string[]
  }): Promise<{ score: number; risk: 'low' | 'medium' | 'high'; flagged: boolean }> {
    void _input
    // 真实 LLM 评估放阶段 2
    return { score: 0.8, risk: 'medium', flagged: true }
  }
}

export default LlmGateL3
