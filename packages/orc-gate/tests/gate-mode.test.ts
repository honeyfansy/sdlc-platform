/**
 * 门禁档位（ADR-014 D1）验收测试：只调判定强度，不动判定逻辑。
 *
 * 1. standard（缺省）：行为与 3.6.0 一致，report 不带 gateMode
 * 2. strict：flag 升 block（L3 shadow 也被收紧）
 * 3. relaxed：只放宽 L3 的 block（L1/L2 确定性判定不受影响）
 * 4. audit-only：全跑全记、不阻断（block/flag 一律记 flag）
 * 5. 多源合并取最严（降严被拒绝）
 * 6. 留痕：report.gateMode + 档位改写时单独发一条 gate 事件
 */

import { describe, expect, it } from 'vitest';
import type { GateConfig } from '@dlc/contracts';
import type { L3Evaluation, L3EvaluationInput, L3Evaluator } from '../src/index.js';
import { GateChainImpl, mergeGateMode, resolveGateDecision } from '../src/index.js';
import { MemoryArtifactStore, MemoryObservability, makeChainInput, makeStageConfig } from './memory.js';

/** 固定返回 flagged 的评估器（L3 判不过，用于观察档位如何改写） */
class FlaggedEvaluator implements L3Evaluator {
  async evaluate(_input: L3EvaluationInput): Promise<L3Evaluation> {
    return { score: 40, risk: 'high', flagged: true };
  }
}

function makeChain() {
  const obs = new MemoryObservability();
  const chain = new GateChainImpl({
    artifactStore: new MemoryArtifactStore(),
    observability: obs,
    l3Evaluator: new FlaggedEvaluator(),
  });
  return { chain, obs };
}

const l3Gates = (mode: GateConfig['mode'], l3Mode: 'shadow' | 'block'): GateConfig[] => [
  { ...(mode !== undefined ? { mode } : {}), l3: { evaluatorRef: 'evaluator/flagged@v1', mode: l3Mode } },
];

describe('resolveGateDecision — 档位改写（纯函数）', () => {
  it('strict：flag 升 block，block 保持', () => {
    expect(resolveGateDecision('strict', { decision: 'flag', decidedBy: 'l3' })).toBe('block');
    expect(resolveGateDecision('strict', { decision: 'block', decidedBy: 'l2' })).toBe('block');
    expect(resolveGateDecision('strict', { decision: 'pass', decidedBy: 'l2' })).toBe('pass');
  });

  it('relaxed：只放宽 L3 的 block，L1/L2 不放宽', () => {
    expect(resolveGateDecision('relaxed', { decision: 'block', decidedBy: 'l3' })).toBe('flag');
    expect(resolveGateDecision('relaxed', { decision: 'block', decidedBy: 'l2' })).toBe('block');
    expect(resolveGateDecision('relaxed', { decision: 'block', decidedBy: 'l1' })).toBe('block');
  });

  it('audit-only：非 pass 一律记 flag', () => {
    expect(resolveGateDecision('audit-only', { decision: 'block', decidedBy: 'l1' })).toBe('flag');
    expect(resolveGateDecision('audit-only', { decision: 'flag', decidedBy: 'l3' })).toBe('flag');
    expect(resolveGateDecision('audit-only', { decision: 'pass', decidedBy: 'l2' })).toBe('pass');
  });
});

describe('mergeGateMode — 多源取最严', () => {
  it('缺省 undefined（按 standard 执行）', () => {
    expect(mergeGateMode(undefined)).toBeUndefined();
    expect(mergeGateMode([{ l2: { rules: [] } }])).toBeUndefined();
  });

  it('同一阶段多份配置：更严者胜出，降严被拒绝', () => {
    expect(mergeGateMode([{ mode: 'audit-only' }, { mode: 'strict' }])).toBe('strict');
    expect(mergeGateMode([{ mode: 'strict' }, { mode: 'audit-only' }])).toBe('strict');
    expect(mergeGateMode([{ mode: 'relaxed' }, { mode: 'audit-only' }])).toBe('relaxed');
  });
});

describe('GateChainImpl.run — 档位生效', () => {
  it('standard（不配 mode）：L3 shadow flagged → flag，report 不带 gateMode', async () => {
    const { chain } = makeChain();
    const report = await chain.run(makeChainInput({ stageConfig: makeStageConfig(l3Gates(undefined, 'shadow')) }));
    expect(report.decision).toBe('flag');
    expect(report.gateMode).toBeUndefined();
  });

  it('strict：L3 shadow 的 flag 被升为 block，并留痕', async () => {
    const { chain, obs } = makeChain();
    const report = await chain.run(makeChainInput({ stageConfig: makeStageConfig(l3Gates('strict', 'shadow')) }));
    expect(report.decision).toBe('block');
    expect(report.decidedBy).toBe('l3'); // 判定人不变，变的只是强度
    expect(report.gateMode).toBe('strict');
    // 层事件保留原判 + 档位改写单独一条
    const gateEvents = obs.events.filter((e) => e.type === 'gate');
    expect(gateEvents.some((e) => e.status === 'flag' && e.gateMode === undefined)).toBe(true);
    expect(gateEvents.some((e) => e.status === 'block' && e.gateMode === 'strict')).toBe(true);
  });

  it('relaxed：L3 block 降为 flag', async () => {
    const { chain } = makeChain();
    const report = await chain.run(makeChainInput({ stageConfig: makeStageConfig(l3Gates('relaxed', 'block')) }));
    expect(report.decision).toBe('flag');
    expect(report.decidedBy).toBe('l3');
    expect(report.gateMode).toBe('relaxed');
  });

  it('audit-only：L2 确定性 block 降为 flag（过渡期照跑照记但不拦）', async () => {
    const { chain } = makeChain();
    const report = await chain.run(
      makeChainInput({
        // 没有 code 产物 → required-artifact-types:code 违规 → 原本 block
        stageConfig: makeStageConfig([{ mode: 'audit-only', l2: { rules: ['required-artifact-types:code'] } }]),
      }),
    );
    expect(report.l2?.passed).toBe(false); // 违规照记
    expect(report.decision).toBe('flag'); // 但不阻断
    expect(report.decidedBy).toBe('l2');
    expect(report.gateMode).toBe('audit-only');
  });

  it('strict + 全通过：pass 不受影响，仍标 gateMode', async () => {
    const { chain } = makeChain();
    const report = await chain.run(
      makeChainInput({ stageConfig: makeStageConfig([{ mode: 'strict', l2: { rules: [] } }]) }),
    );
    expect(report.decision).toBe('pass');
    expect(report.gateMode).toBe('strict');
  });
});