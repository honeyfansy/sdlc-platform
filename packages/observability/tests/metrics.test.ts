/**
 * G-06 度量聚合（src/metrics.ts）——只读纯函数用例：
 * 单轨（回归守卫：aggregateBhsSeries / aggregateGateCounts / aggregateFailureModes /
 * buildMetricsSummary 既有行为不变）+ 三轨（① aggregateAiOutputQuality ② aggregateBeforeAfter
 * ③ aggregateTeamComparison + buildThreeTrackMetrics 组装，对照组数据留集成阶段）。
 */
import { describe, expect, it } from 'vitest';
import type { TraceEvent } from '@dlc/contracts';
import {
  aggregateAiOutputQuality,
  aggregateBeforeAfter,
  aggregateBhsSeries,
  aggregateEpochOutcomes,
  aggregateFailureModes,
  aggregateGateCounts,
  aggregateTeamComparison,
  buildMetricsSummary,
  buildThreeTrackMetrics,
  THREE_TRACK_CONTROL_GROUP_NOTE,
  type AiOutputQuality,
  type BeforeAfterComparison,
  type TeamComparisonResult,
} from '../src/index.js';

const TS = '2025-03-14T10:00:00.000Z';
const FIXED_NOW = '2025-03-14T12:00:00.000Z';

function ev(over: Partial<TraceEvent> & { spanId: string }): TraceEvent {
  return { traceId: 'tr-1', type: 'stage-start', timestamp: TS, ...over };
}

// ===========================================================================
// 单轨（回归守卫）
// ===========================================================================

describe('单轨聚合（回归守卫：既有函数行为不变）', () => {
  it('aggregateBhsSeries：按 trace 分组、时间序、平均分', () => {
    const events = [
      ev({ spanId: 'a', type: 'stage-start', stageId: 'requirement' }),
      ev({ spanId: 'b', type: 'stage-end', parentSpanId: 'a', stageId: 'requirement', status: 'FAILED' }),
    ];
    const series = aggregateBhsSeries(events);
    expect(series.count).toBe(1);
    expect(series.points[0]?.score).toBe(80); // toolRepetition=1 → -20
    expect(series.average).toBe(80);
    expect(series.points[0]?.traceId).toBe('tr-1');
  });

  it('aggregateGateCounts：gate 通过/拦截/标记 + human-gate 放行/打回', () => {
    const events = [
      ev({ spanId: 'g1', type: 'gate', stageId: 'requirement', status: 'PASS' }),
      ev({ spanId: 'g2', type: 'gate', stageId: 'requirement', status: 'BLOCK' }),
      ev({ spanId: 'g3', type: 'gate', stageId: 'requirement', status: 'FLAG' }),
      ev({ spanId: 'h1', type: 'human-gate', stageId: 'requirement', status: 'APPROVED' }),
      ev({ spanId: 'h2', type: 'human-gate', stageId: 'requirement', status: 'REJECT' }),
    ];
    expect(aggregateGateCounts(events)).toEqual({
      gatePassed: 1,
      gateBlocked: 1,
      gateFlagged: 1,
      humanApproved: 1,
      humanBlocked: 1,
      total: 5,
    });
  });

  it('aggregateFailureModes：Top-N 按 seen 降序，GATE_BLOCKED 由 type+status 派生', () => {
    const events = [
      ev({ spanId: 'g1', type: 'gate', stageId: 'requirement', status: 'BLOCK' }),
      ev({ spanId: 'g2', type: 'gate', stageId: 'requirement', status: 'BLOCK' }),
      ev({ spanId: 'g3', type: 'gate', stageId: 'requirement', status: 'PASS' }),
    ];
    expect(aggregateFailureModes(events)).toEqual([
      { code: 'GATE_BLOCKED', seen: 2, lastSeen: TS, reason: 'BLOCK' },
    ]);
  });

  it('buildMetricsSummary：诊断 + 三组聚合摘要结构', () => {
    const summary = buildMetricsSummary([], { totalEvents: 0 });
    expect(summary.diagnostics).toEqual({
      totalEvents: 0,
      validationIssues: 0,
      persistenceFailures: 0,
      exporterResults: 0,
    });
    expect(summary.bhs.count).toBe(0);
    expect(summary.gates.total).toBe(0);
    expect(summary.failureModes).toEqual([]);
    expect(typeof summary.generatedAt).toBe('string');
  });
});

// ===========================================================================
// 轨道① AI 产出质量
// ===========================================================================

describe('aggregateAiOutputQuality（轨道①：Gate 拒收率 / 返工率 / 边界泄漏）', () => {
  it('Gate 拒收率 = block 数 / 总 gate 数', () => {
    const events = [
      ev({ spanId: 'g1', type: 'gate', stageId: 'requirement', status: 'BLOCK' }),
      ev({ spanId: 'g2', type: 'gate', stageId: 'requirement', status: 'FAILED' }),
      ev({ spanId: 'g3', type: 'gate', stageId: 'requirement', status: 'PASS' }),
      ev({ spanId: 'g4', type: 'gate', stageId: 'requirement', status: 'FLAG' }),
    ];
    const q: AiOutputQuality = aggregateAiOutputQuality(events);
    expect(q.gateTotal).toBe(4);
    expect(q.gateBlocked).toBe(2);
    expect(q.gateRejectionRate).toBe(50); // 2/4 → 50%
  });

  it('无 gate → 拒收率 0（除零守卫）', () => {
    const q = aggregateAiOutputQuality([ev({ spanId: 'a', type: 'stage-start', stageId: 'requirement' })]);
    expect(q.gateTotal).toBe(0);
    expect(q.gateBlocked).toBe(0);
    expect(q.gateRejectionRate).toBe(0);
  });

  it('返工：同 stageId 多次 stage-start → 每次重入计 1；返工率 = 重入 / 总进入', () => {
    const events = [
      ev({ spanId: 's1', type: 'stage-start', stageId: 'develop' }),
      ev({ spanId: 's1e', type: 'stage-end', parentSpanId: 's1', stageId: 'develop', status: 'FAILED' }),
      ev({ spanId: 's2', type: 'stage-start', stageId: 'develop' }), // 重入 1
      ev({ spanId: 's3', type: 'stage-start', stageId: 'develop' }), // 重入 2
      ev({ spanId: 's4', type: 'stage-start', stageId: 'requirement' }), // 首次，不计
    ];
    const q = aggregateAiOutputQuality(events);
    expect(q.reworkCount).toBe(2);
    expect(q.reworkRate).toBe(50); // 2 重入 / 4 次进入
  });

  it('边界泄漏：MVP 恒 0（TODO：需缺陷库数据，集成阶段接入）', () => {
    expect(aggregateAiOutputQuality([]).boundaryLeakage).toBe(0);
  });

  it('全空事件 → 全 0 结构', () => {
    expect(aggregateAiOutputQuality([])).toEqual({
      gateTotal: 0,
      gateBlocked: 0,
      gateRejectionRate: 0,
      reworkCount: 0,
      reworkRate: 0,
      boundaryLeakage: 0,
    });
  });
});

// ===========================================================================
// 轨道② 前后对比
// ===========================================================================

describe('aggregateBeforeAfter（轨道②：基线 vs 接入后）', () => {
  it('delta / deltaPct / improved 与 baselineGrade 同语义（lower-is-better）', () => {
    const result: BeforeAfterComparison = aggregateBeforeAfter(
      { gateRejectionRate: 20, reworkRate: 30 },
      { gateRejectionRate: 12, reworkRate: 30 },
    );
    expect(result.metrics).toEqual([
      { metric: 'gateRejectionRate', baseline: 20, current: 12, delta: -8, deltaPct: -40, improved: true },
      { metric: 'reworkRate', baseline: 30, current: 30, delta: 0, deltaPct: 0, improved: false },
    ]);
    expect(result.summary).toEqual({ improved: 1, unchanged: 1, regressed: 0 });
  });

  it('baseline = 0 → deltaPct 除零守卫取 0（与 baselineGrade 一致）', () => {
    const result = aggregateBeforeAfter({ x: 0 }, { x: 5 });
    expect(result.metrics[0]).toEqual({
      metric: 'x',
      baseline: 0,
      current: 5,
      delta: 5,
      deltaPct: 0,
      improved: false,
    });
  });

  it('added / removed：仅单侧存在的指标不进 metrics，分别归入 added / removed', () => {
    const result = aggregateBeforeAfter({ removed: 1, both: 1 }, { added: 2, both: 1 });
    expect(result.metrics).toEqual([
      { metric: 'both', baseline: 1, current: 1, delta: 0, deltaPct: 0, improved: false },
    ]);
    expect(result.addedMetrics).toEqual(['added']);
    expect(result.removedMetrics).toEqual(['removed']);
    expect(result.summary).toEqual({ improved: 0, unchanged: 1, regressed: 0 });
  });

  it('空快照：基线空 → 全 added；双侧空 → 全空', () => {
    expect(aggregateBeforeAfter({}, { a: 1 }).addedMetrics).toEqual(['a']);
    expect(aggregateBeforeAfter({}, {})).toEqual({
      metrics: [],
      removedMetrics: [],
      addedMetrics: [],
      summary: { improved: 0, unchanged: 0, regressed: 0 },
    });
  });
});

// ===========================================================================
// 轨道③ 团队对比
// ===========================================================================

describe('aggregateTeamComparison（轨道③：团队对比，MVP 前缀近似分组）', () => {
  it('按 stageId 前缀分组：每团队统计 eventCount / traceCount / 拒收率 / 平均 BHS', () => {
    const events = [
      // Team A（stageId 前缀 alpha）：干净 trace → BHS 100
      ev({ traceId: 'trA', spanId: 'a1', type: 'stage-start', stageId: 'alpha-req' }),
      ev({ traceId: 'trA', spanId: 'a2', type: 'gate', stageId: 'alpha-lint', status: 'PASS' }),
      // Team B（stageId 前缀 beta）：重入 → BHS 85，1 个 gate BLOCK
      ev({ traceId: 'trB', spanId: 'b1', type: 'stage-start', stageId: 'beta-req' }),
      ev({ traceId: 'trB', spanId: 'b2', type: 'stage-start', stageId: 'beta-req' }),
      ev({ traceId: 'trB', spanId: 'b3', type: 'gate', stageId: 'beta-lint', status: 'BLOCK' }),
    ];
    const result: TeamComparisonResult = aggregateTeamComparison(events, [
      { name: 'TeamA', stageIdPrefix: 'alpha' },
      { name: 'TeamB', stageIdPrefix: 'beta' },
    ]);
    expect(result.teams).toHaveLength(2);
    expect(result.teams[0]).toEqual({
      name: 'TeamA',
      aiIntegrated: undefined,
      eventCount: 2,
      traceCount: 1,
      averageBhs: 100,
      gateTotal: 1,
      gateBlocked: 0,
      gateRejectionRate: 0,
    });
    expect(result.teams[1]).toEqual({
      name: 'TeamB',
      aiIntegrated: undefined,
      eventCount: 3,
      traceCount: 1,
      averageBhs: 85,
      gateTotal: 1,
      gateBlocked: 1,
      gateRejectionRate: 100,
    });
    expect(result.unassignedEvents).toBe(0);
  });

  it('aiIntegrated 标注透传（对照组分组依据，MVP 仅标注不参与计算）', () => {
    const result = aggregateTeamComparison(
      [ev({ spanId: 'a', type: 'stage-start', stageId: 'x-req' })],
      [{ name: 'Control', stageIdPrefix: 'x', aiIntegrated: false }],
    );
    expect(result.teams[0]?.aiIntegrated).toBe(false);
    expect(result.teams[0]?.eventCount).toBe(1);
  });

  it('group 字段精确匹配（MVP 近似：TraceEvent 无该字段，schemaless 读入）', () => {
    const event = { ...ev({ spanId: 'a', type: 'stage-start', stageId: 'requirement' }), group: 'teamC' } as TraceEvent;
    const result = aggregateTeamComparison([event], [{ name: 'TeamC', group: 'teamC' }]);
    expect(result.teams[0]?.eventCount).toBe(1);
    expect(result.unassignedEvents).toBe(0);
  });

  it('traceId 前缀分组', () => {
    const events = [
      ev({ traceId: 'projX-001', spanId: 'a', type: 'stage-start', stageId: 'requirement' }),
      ev({ traceId: 'other-002', spanId: 'b', type: 'stage-start', stageId: 'requirement' }),
    ];
    const result = aggregateTeamComparison(events, [{ name: 'P', traceIdPrefix: 'projX-' }]);
    expect(result.teams[0]?.eventCount).toBe(1);
    expect(result.unassignedEvents).toBe(1);
  });

  it('首中即归属：事件只归第一个命中的团队（不重复计数）', () => {
    const events = [ev({ spanId: 'a', type: 'stage-start', stageId: 'xy-req' })];
    const result = aggregateTeamComparison(events, [
      { name: 'First', stageIdPrefix: 'x' },
      { name: 'Second', stageIdPrefix: 'xy' },
    ]);
    expect(result.teams[0]?.eventCount).toBe(1);
    expect(result.teams[1]?.eventCount).toBe(0);
  });

  it('空规则 → teams 空、事件全归 unassigned', () => {
    const result = aggregateTeamComparison([ev({ spanId: 'a' })], []);
    expect(result.teams).toEqual([]);
    expect(result.unassignedEvents).toBe(1);
  });
});

// ===========================================================================
// buildThreeTrackMetrics（三轨组装）
// ===========================================================================

describe('buildThreeTrackMetrics（三轨组装 + 对照组说明）', () => {
  it('三轨结构 + 对照组说明 + generatedAt 注入（确定性）', () => {
    const metrics = buildThreeTrackMetrics([], { generatedAt: FIXED_NOW });
    expect(metrics.aiOutputQuality).toEqual({
      gateTotal: 0,
      gateBlocked: 0,
      gateRejectionRate: 0,
      reworkCount: 0,
      reworkRate: 0,
      boundaryLeakage: 0,
    });
    expect(metrics.beforeAfter.metrics).toEqual([]);
    expect(metrics.teamComparison).toEqual([]);
    expect(metrics.unassignedEvents).toBe(0);
    expect(metrics.controlGroupNote).toBe(THREE_TRACK_CONTROL_GROUP_NOTE);
    expect(metrics.generatedAt).toBe(FIXED_NOW);
  });

  it('默认当前指标集 = bhs / gateRejectionRate / reworkRate / boundaryLeakage；配 baseline 出前后对比', () => {
    const events = [
      ev({ spanId: 'g1', type: 'gate', stageId: 'requirement', status: 'BLOCK' }),
      ev({ spanId: 's1', type: 'stage-start', stageId: 'requirement' }),
    ];
    const metrics = buildThreeTrackMetrics(events, {
      baseline: { gateRejectionRate: 40, bhs: 90 },
      generatedAt: FIXED_NOW,
    });
    // 当前快照：拒收率 = 1/1 → 100；BHS = 干净 trace → 100；返工 0；泄漏 0
    const byName = new Map(metrics.beforeAfter.metrics.map((m) => [m.metric, m]));
    expect(byName.get('gateRejectionRate')).toEqual({
      metric: 'gateRejectionRate',
      baseline: 40,
      current: 100,
      delta: 60,
      deltaPct: 150,
      improved: false,
    });
    expect(byName.get('bhs')).toEqual({
      metric: 'bhs',
      baseline: 90,
      current: 100,
      delta: 10,
      deltaPct: (10 / 90) * 100,
      improved: false,
    });
    expect(metrics.beforeAfter.addedMetrics).toEqual(['boundaryLeakage', 'reworkRate']);
  });

  it('currentMetrics 覆盖：集成阶段可用真实缺陷库泄漏率替换默认 0（对照组 TODO 接入点）', () => {
    const metrics = buildThreeTrackMetrics([], {
      baseline: { boundaryLeakage: 12 },
      currentMetrics: { boundaryLeakage: 4, gateRejectionRate: 8 },
      generatedAt: FIXED_NOW,
    });
    const byName = new Map(metrics.beforeAfter.metrics.map((m) => [m.metric, m]));
    expect(byName.get('boundaryLeakage')).toEqual({
      metric: 'boundaryLeakage',
      baseline: 12,
      current: 4,
      delta: -8,
      deltaPct: (-8 / 12) * 100,
      improved: true,
    });
    expect(metrics.beforeAfter.addedMetrics).toEqual(['gateRejectionRate']);
  });

  it('teamGroups 透传 → teamComparison + unassignedEvents', () => {
    const events = [
      ev({ traceId: 'trA', spanId: 'a', type: 'stage-start', stageId: 'alpha-req' }),
      ev({ traceId: 'trB', spanId: 'b', type: 'stage-start', stageId: 'other-req' }),
    ];
    const metrics = buildThreeTrackMetrics(events, {
      teamGroups: [{ name: 'TeamA', stageIdPrefix: 'alpha' }],
      generatedAt: FIXED_NOW,
    });
    expect(metrics.teamComparison).toHaveLength(1);
    expect(metrics.teamComparison[0]?.eventCount).toBe(1);
    expect(metrics.unassignedEvents).toBe(1);
  });
});

// ===========================================================================
// 接管分栏（ADR-016 P1c）
// ===========================================================================

describe('aggregateEpochOutcomes（失败率按 epoch 分栏）', () => {
  it('空事件 → 两栏全 0，失败率 0（除零守卫）', () => {
    expect(aggregateEpochOutcomes([])).toEqual({
      firstRun: { total: 0, done: 0, blocked: 0, failed: 0, failureRate: 0 },
      takeover: { total: 0, done: 0, blocked: 0, failed: 0, failureRate: 0 },
    });
  });

  it('stage-end 按 epoch 分栏；start/gate 等非终态事件不计数', () => {
    const events = [
      ev({ spanId: 's0', type: 'stage-start', stageId: 'a' }),
      ev({ spanId: 'e0', type: 'stage-end', stageId: 'a', status: 'success' }),
      ev({ spanId: 'e1', type: 'stage-end', stageId: 'b', status: 'FAILED' }),
      ev({ spanId: 'g0', type: 'gate', stageId: 'b', status: 'BLOCK' }),
      ev({ spanId: 'e2', type: 'stage-end', stageId: 'c', status: 'success', epoch: 0 }),
      ev({ spanId: 't1', type: 'lifecycle', stageId: 'a', status: 'takeover', epoch: 1 }),
      ev({ spanId: 'e3', type: 'stage-end', stageId: 'a', status: 'failed', epoch: 1 }),
      ev({ spanId: 'e4', type: 'stage-end', stageId: 'a', status: 'success', epoch: 1 }),
      ev({ spanId: 'e5', type: 'stage-end', stageId: 'b', status: 'GATE_BLOCKED', epoch: 2 }),
    ];
    const out = aggregateEpochOutcomes(events);
    expect(out.firstRun).toEqual({ total: 3, done: 2, blocked: 0, failed: 1, failureRate: 0.333 });
    expect(out.takeover).toEqual({ total: 3, done: 1, blocked: 1, failed: 1, failureRate: 0.333 });
  });

  it('旧事件缺 epoch 归首跑；blocked 不计入失败率分子', () => {
    const events = [
      ev({ spanId: 'e1', type: 'stage-end', status: 'success' }),
      ev({ spanId: 'e2', type: 'stage-end', status: 'GATE_BLOCKED' }),
    ];
    const out = aggregateEpochOutcomes(events);
    expect(out.firstRun).toEqual({ total: 2, done: 1, blocked: 1, failed: 0, failureRate: 0 });
    expect(out.takeover.total).toBe(0);
  });

  it('buildMetricsSummary 带上 epochOutcomes（既有字段不变）', () => {
    const summary = buildMetricsSummary(
      [ev({ spanId: 'e1', type: 'stage-end', status: 'failed', epoch: 1 })],
      { totalEvents: 1 },
    );
    expect(summary.epochOutcomes.takeover.failed).toBe(1);
    expect(summary.epochOutcomes.takeover.failureRate).toBe(1);
    expect(summary.epochOutcomes.firstRun.total).toBe(0);
  });
});
