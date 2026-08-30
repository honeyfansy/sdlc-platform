/**
 * workflow-logic 纯函数单测（无需 Temporal server）：
 * topoOrder / isReady / nextStatus / applyDecision / retryState / isAllTerminal / bumpVersion。
 * 语义对齐 orc-flow（StageStateMachine / FlowTemplateInterpreter），双实现一致性校验。
 */
import { describe, expect, it } from 'vitest';
import type { HumanGateConfig, HumanGateDecision, StageNode, StageResult, StageState } from '@dlc/contracts';
import {
  applyDecision,
  buildResumeCheckpoint,
  bumpVersion,
  createInitialState,
  isAllTerminal,
  isGatePending,
  isReady,
  nextStatus,
  retryState,
  shouldHumanGate,
  startState,
  topoOrder,
} from '../src/workflow-logic.js';

const NOW = '2026-08-29T00:00:00.000Z';

function stage(overrides: Partial<StageState> = {}): StageState {
  return { status: 'pending', mode: 'ai', artifacts: [], updatedAt: NOW, ...overrides };
}

function node(stageId: string, dependsOn: StageNode['dependsOn'] = [], extra: Partial<StageNode> = {}): StageNode {
  return { stageId, libraryRef: 'dev', dependsOn, optional: false, mode: 'ai', ...extra };
}

function result(status: StageResult['status']): StageResult {
  return { status, artifacts: [], metrics: { tokens: 0, durationMs: 0, retries: 0 } };
}

function decision(
  d: HumanGateDecision['decision'],
  overrides: Partial<HumanGateDecision> = {},
): HumanGateDecision {
  return { decision: d, reviewer: 'tester', timestamp: NOW, ...overrides };
}

// ===========================================================================
// topoOrder：Kahn 拓扑排序 + 环检测
// ===========================================================================

describe('topoOrder', () => {
  it('线性链按依赖序输出', () => {
    const nodes = [node('a'), node('b', [{ nodeId: 'a', waitFor: 'all' }]), node('c', [{ nodeId: 'b', waitFor: 'all' }])];
    expect(topoOrder(nodes)).toEqual(['a', 'b', 'c']);
  });

  it('并行分支：同层按声明序，确定性', () => {
    const nodes = [
      node('a'),
      node('b', [{ nodeId: 'a', waitFor: 'all' }]),
      node('c', [{ nodeId: 'a', waitFor: 'all' }]),
      node('d', [{ nodeId: 'b', waitFor: 'all' }, { nodeId: 'c', waitFor: 'all' }]),
    ];
    const ordered = topoOrder(nodes);
    expect(ordered[0]).toBe('a');
    expect(ordered[3]).toBe('d');
    // b 与 c 同层：按声明序 b 先于 c
    expect(ordered.indexOf('b')).toBeLessThan(ordered.indexOf('c'));
  });

  it('存在环 → 抛错（环内节点被报告）', () => {
    const nodes = [
      node('a', [{ nodeId: 'c', waitFor: 'all' }]),
      node('b', [{ nodeId: 'a', waitFor: 'all' }]),
      node('c', [{ nodeId: 'b', waitFor: 'all' }]),
    ];
    expect(() => topoOrder(nodes)).toThrow(/环/);
  });

  it('依赖不存在的节点 → 抛错', () => {
    const nodes = [node('a', [{ nodeId: 'ghost', waitFor: 'all' }])];
    expect(() => topoOrder(nodes)).toThrow(/ghost/);
  });

  it('重复 stageId → 抛错', () => {
    const nodes = [node('a'), node('a')];
    expect(() => topoOrder(nodes)).toThrow(/重复/);
  });
});

// ===========================================================================
// isReady：readiness 门（all/any + optional）
// ===========================================================================

describe('isReady', () => {
  const nodes = new Map<string, StageNode>([
    ['a', node('a')],
    ['b', node('b', [{ nodeId: 'a', waitFor: 'all' }])],
    ['c', node('c', [{ nodeId: 'a', waitFor: 'any' }, { nodeId: 'd', waitFor: 'any' }])],
    ['e', node('e', [{ nodeId: 'f', waitFor: 'all', optional: true }])],
  ]);

  it('无依赖 → ready', () => {
    expect(isReady('a', { a: stage() }, nodes).ready).toBe(true);
  });

  it('waitFor all：上游 done → ready；pending → 不 ready', () => {
    expect(isReady('b', { a: stage({ status: 'done' }), b: stage() }, nodes).ready).toBe(true);
    expect(isReady('b', { a: stage({ status: 'pending' }), b: stage() }, nodes).ready).toBe(false);
  });

  it('waitFor any：任一满足即可', () => {
    expect(isReady('c', { a: stage({ status: 'done' }), d: stage({ status: 'pending' }), c: stage() }, nodes).ready).toBe(true);
    expect(isReady('c', { a: stage({ status: 'pending' }), d: stage({ status: 'failed' }), c: stage() }, nodes).ready).toBe(false);
  });

  it('optional：上游 skipped 满足；非 optional 的 skipped 不满足', () => {
    expect(isReady('e', { f: stage({ status: 'skipped' }), e: stage() }, nodes).ready).toBe(true);
    const strict = new Map([['e2', node('e2', [{ nodeId: 'f', waitFor: 'all' }])]]);
    expect(isReady('e2', { f: stage({ status: 'skipped' }), e2: stage() }, strict).ready).toBe(false);
  });

  it('不存在的 stageId → 抛错', () => {
    expect(() => isReady('ghost', {}, nodes)).toThrow(/ghost/);
  });
});

// ===========================================================================
// createInitialState / startState / nextStatus
// ===========================================================================

describe('createInitialState / startState', () => {
  it('mode:skip → skipped 终态；否则 pending', () => {
    expect(createInitialState(node('a', [], { mode: 'skip' }), NOW).status).toBe('skipped');
    expect(createInitialState(node('a'), NOW).status).toBe('pending');
  });

  it('startState：pending → in-progress；非 pending 抛错', () => {
    const s = createInitialState(node('a'), NOW);
    expect(startState(s, NOW).status).toBe('in-progress');
    expect(() => startState(stage({ status: 'done' }), NOW)).toThrow(/start/);
  });
});

describe('nextStatus（状态转移纯函数）', () => {
  const running = stage({ status: 'in-progress' });

  it('SUCCESS → done（清 prevStatus）', () => {
    const s = nextStatus(running, result('SUCCESS'), false);
    expect(s.status).toBe('done');
    expect(s.prevStatus).toBeUndefined();
  });

  it('SUCCESS + humanGate 开启 → needs-review（记录 prevStatus=in-progress）', () => {
    const s = nextStatus(running, result('SUCCESS'), true);
    expect(s.status).toBe('needs-review');
    expect(s.prevStatus).toBe('in-progress');
  });

  it('NEEDS_REVIEW（shouldHumanGate 判定 true）→ needs-review（prevStatus=in-progress）', () => {
    // 三档判定已上移 shouldHumanGate：NEEDS_REVIEW 任何档都拦 → 判定结果为 true。
    const s = nextStatus(running, result('NEEDS_REVIEW'), true);
    expect(s.status).toBe('needs-review');
    expect(s.prevStatus).toBe('in-progress');
  });

  it('GATE_BLOCKED → blocked（与 FAILED 严格分离 QC-05）', () => {
    const r: StageResult = {
      ...result('GATE_BLOCKED'),
      gateReport: { decision: 'block', decidedBy: 'l2' },
    };
    const s = nextStatus(running, r, false);
    expect(s.status).toBe('blocked');
    expect(s.failure?.code).toBe('GATE_BLOCKED');
    expect(s.failure?.retryable).toBe(true);
  });

  it('gateReport.decision=block 双保险 → blocked', () => {
    const r: StageResult = {
      ...result('SUCCESS'),
      gateReport: { decision: 'block', decidedBy: 'l2' },
    };
    const s = nextStatus(running, r, false);
    expect(s.status).toBe('blocked');
  });

  it('裸 GATE_BLOCKED（无 gateReport）→ blocked，retryable=false（flow-engine toFailure 对齐）', () => {
    const s = nextStatus(running, result('GATE_BLOCKED'), false);
    expect(s.status).toBe('blocked');
    expect(s.failure?.retryable).toBe(false);
  });

  it('FAILED → failed（不触发自动重试语义：状态终态）', () => {
    const s = nextStatus(running, result('FAILED'), false);
    expect(s.status).toBe('failed');
    expect(s.failure?.code).toBe('EXEC_FAILED');
  });
});

describe('shouldHumanGate（人工 Gate 三档判定，对齐 @dlc/contracts shouldRequestHumanGate）', () => {
  const boundary: HumanGateConfig = { enabled: true, tier: 'boundary' };
  const conditional: HumanGateConfig = { enabled: true, tier: 'conditional' };
  const auto: HumanGateConfig = { enabled: true, tier: 'auto' };

  it('NEEDS_REVIEW 任何档都拦（工具主动上报优先）', () => {
    expect(shouldHumanGate('NEEDS_REVIEW', auto, 'dev', 't')).toBe(true);
    expect(shouldHumanGate('NEEDS_REVIEW', { enabled: false }, 'dev', 't')).toBe(true);
  });

  it('enabled=false 且非 NEEDS_REVIEW → 不拦', () => {
    expect(shouldHumanGate('SUCCESS', { enabled: false }, 'dev', 't')).toBe(false);
    expect(shouldHumanGate('SUCCESS', undefined, 'dev', 't')).toBe(false);
  });

  it('boundary 档（默认）enabled 即强制人工', () => {
    expect(shouldHumanGate('SUCCESS', boundary, 'dev', 't')).toBe(true);
    expect(shouldHumanGate('SUCCESS', { enabled: true }, 'dev', 't')).toBe(true); // 未标 tier 默认 boundary
  });

  it('conditional 档仅高危出口（blocking 或 test-case-review）才拦', () => {
    expect(shouldHumanGate('SUCCESS', conditional, 'dev', 't')).toBe(false);
    expect(shouldHumanGate('SUCCESS', { ...conditional, blocking: true }, 'dev', 't')).toBe(true);
    expect(shouldHumanGate('SUCCESS', conditional, 'test-case-review', 't')).toBe(true);
  });

  it('auto 档仅 10% 抽检兜底（确定性采样）', () => {
    // 暴力找命中种子（10% 命中率，1000 候选必有）
    let hitSeed = '';
    for (let i = 0; i < 1000; i += 1) {
      if (shouldHumanGate('SUCCESS', auto, 'dev', `seed-${i}`)) {
        hitSeed = `seed-${i}`;
        break;
      }
    }
    expect(hitSeed).not.toBe('');
    expect(shouldHumanGate('SUCCESS', auto, 'dev', hitSeed)).toBe(true);
    expect(shouldHumanGate('SUCCESS', auto, 'dev', hitSeed)).toBe(true); // 确定性：同种子恒定
  });
});

// ===========================================================================
// applyDecision / retryState / isAllTerminal / bumpVersion
// ===========================================================================

describe('applyDecision（人工决策落态）', () => {
  const review = stage({ status: 'needs-review', prevStatus: 'in-progress' });

  it('approve → done（恢复 prevStatus 完成态）', () => {
    const s = applyDecision(review, decision('approve'));
    expect(s.status).toBe('done');
    expect(s.prevStatus).toBeUndefined();
  });

  it('reject → in-progress，attempts+1，保留最近 failure', () => {
    const s = applyDecision(review, decision('reject', { comment: '重写' }));
    expect(s.status).toBe('in-progress');
    expect(s.failure?.attempts).toBe(1);
    expect(s.failure?.code).toBe('REJECTED');
    expect(s.failure?.reason).toBe('重写');
  });

  it('request-changes → in-progress，attempts+1（多轮累积）', () => {
    const once = applyDecision(review, decision('request-changes'));
    const twice = applyDecision({ ...once, status: 'needs-review' as const, prevStatus: 'in-progress' as const }, decision('request-changes'));
    expect(once.failure?.attempts).toBe(1);
    expect(twice.failure?.attempts).toBe(2);
  });

  it('打回时产物版本递增（上轮输出作废）', () => {
    const withArtifacts = {
      ...review,
      artifacts: [{ artifactId: 'x', stage: 'prepare', type: 'doc' as const, version: 'v1', uri: 'u', checksum: 'c', metaHeader: { type: 'doc', stage: 'prepare', generated_at: NOW, contractVersion: 'v1', based_on: {} } }],
    };
    const s = applyDecision(withArtifacts, decision('reject'));
    expect(s.artifacts[0]?.version).toBe('v2');
  });

  it('非 needs-review 阶段裁决 → 抛错', () => {
    expect(() => applyDecision(stage(), decision('approve'))).toThrow(/needs-review/);
  });
});

describe('retryState（retry-stage 信号）', () => {
  it('failed → in-progress，attempts+1', () => {
    const failed = stage({ status: 'failed', failure: { code: 'EXEC_FAILED', reason: 'x', retryable: false, attempts: 1 } });
    const s = retryState(failed, '重试原因');
    expect(s.status).toBe('in-progress');
    expect(s.failure?.attempts).toBe(2);
    expect(s.failure?.code).toBe('EXEC_FAILED');
  });

  it('blocked → in-progress；pending → 抛错', () => {
    const blocked = stage({ status: 'blocked', failure: { code: 'GATE_BLOCKED', reason: 'g', retryable: true, attempts: 1 } });
    expect(retryState(blocked, undefined).status).toBe('in-progress');
    expect(() => retryState(stage(), undefined)).toThrow(/retry/);
  });
});

describe('isAllTerminal / bumpVersion', () => {
  it('全部终态（done/skipped/blocked/failed）→ true；needs-review/pending → false', () => {
    expect(
      isAllTerminal({ a: stage({ status: 'done' }), b: stage({ status: 'skipped' }), c: stage({ status: 'blocked' }), d: stage({ status: 'failed' }) }),
    ).toBe(true);
    expect(isAllTerminal({ a: stage({ status: 'needs-review' }) })).toBe(false);
    expect(isAllTerminal({ a: stage({ status: 'pending' }) })).toBe(false);
    expect(isAllTerminal({ a: stage({ status: 'in-progress' }) })).toBe(false);
  });

  it('bumpVersion：v1→v2；v3.2→v3.3；无数字后缀追加 .1', () => {
    expect(bumpVersion('v1')).toBe('v2');
    expect(bumpVersion('v3.2')).toBe('v3.3');
    expect(bumpVersion('abc')).toBe('abc.1');
  });
});

// ===========================================================================
// G-18 断点续跑（buildResumeCheckpoint）/ G-09 挂起等人工（isGatePending）
// ===========================================================================

describe('isGatePending（G-09 挂起等人工批准 = pending_gate 语义）', () => {
  it('needs-review / back-to-spec-pending = 挂起等人工；其余状态不是', () => {
    expect(isGatePending('needs-review')).toBe(true);
    expect(isGatePending('back-to-spec-pending')).toBe(true);
    for (const s of ['pending', 'in-progress', 'done', 'skipped', 'blocked', 'failed'] as const) {
      expect(isGatePending(s)).toBe(false);
    }
  });
});

describe('buildResumeCheckpoint（G-18 断点推导）', () => {
  it('done→completedStages；needs-review→needsReviewStages；in-progress→inFlightStage', () => {
    const stages: Record<string, StageState> = {
      a: stage({ status: 'done' }),
      b: stage({ status: 'needs-review' }),
      c: stage({ status: 'in-progress' }),
      d: stage({ status: 'pending' }),
    };
    expect(buildResumeCheckpoint('wf-1', 'proj-1', ['a', 'b', 'c', 'd'], stages)).toEqual({
      workflowId: 'wf-1',
      projectId: 'proj-1',
      completedStages: ['a'],
      inFlightStage: 'c',
      needsReviewStages: ['b'],
      terminal: false,
    });
  });

  it('skipped 计入 completedStages；back-to-spec-pending 计入 needsReviewStages', () => {
    const stages: Record<string, StageState> = {
      a: stage({ status: 'skipped' }),
      b: stage({ status: 'back-to-spec-pending' }),
    };
    const cp = buildResumeCheckpoint('wf-2', 'proj-2', ['a', 'b'], stages);
    expect(cp.completedStages).toEqual(['a']);
    expect(cp.needsReviewStages).toEqual(['b']);
    expect(cp.terminal).toBe(false);
  });

  it('全终态 → terminal=true、无挂起/进行中', () => {
    const stages: Record<string, StageState> = {
      a: stage({ status: 'done' }),
      b: stage({ status: 'blocked' }),
    };
    const cp = buildResumeCheckpoint('wf-3', 'proj-3', ['a', 'b'], stages);
    expect(cp.terminal).toBe(true);
    expect(cp.completedStages).toEqual(['a']); // blocked 非「已完成」，留给 getPipeline 全量视图
    expect(cp.inFlightStage).toBeUndefined();
    expect(cp.needsReviewStages).toEqual([]);
  });
});
