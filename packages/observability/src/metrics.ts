/**
 * G-06 度量看板 v1 — observability 只读聚合层（WBS 4.6）
 *
 * 提供三组**只读聚合纯函数**（输入 = TraceEvent[]，输出 = 结构化指标，无副作用）：
 * - aggregateBhsSeries：按 traceId 分组算 BHS 序列（复用 bhs.ts 的 computeBhsFromEvents），
 *   时间序输出，供「双周趋势」展示（x 轴 = 最近事件时间，y 轴 = BHS 0-100）。
 * - aggregateGateCounts：从 gate / human-gate 事件统计 通过 / 拦截 / 标记 元指标。
 * - aggregateFailureModes：从 failure.code（事件运行时携带）或事件 type+status 派生
 *   失败模式，聚合 Top-N（复用 plugin-runtime failure-modes 语义：code / seen / lastSeen，
 *   按 seen 降序——4.4 双周汇总「top 失败模式」口径）。
 *
 * v2 范围：单轨度量（全量事件流聚合）+ 三轨度量**只读纯函数**（零契约变更，独立输出）：
 * - aggregateAiOutputQuality：① AI 产出质量（Gate 拒收率 / 返工率 / 边界泄漏）
 * - aggregateBeforeAfter：② 前后对比（基线 vs 接入后，delta/deltaPct，与 baseline-scripts
 *   baselineGrade 同语义；本包为叶子依赖不 import baseline-scripts，本地实现等价口径）
 * - aggregateTeamComparison：③ 团队对比（接入 vs 未接入，按 projectId/stageId 前缀近似分组）
 * - buildThreeTrackMetrics / ThreeTrackMetrics：三轨组装（MetricsSummary 不扩展，避免契约变更）
 *
 * MVP 数据源仍是 TraceEvent：projectId 缺字段（P7 已知 TODO）时用 stageId/traceId 前缀或
 * schemaless group 字段近似分组；对照组数据（未接入团队基线 / 历史缺陷库回溯）留集成阶段
 * （见 THREE_TRACK_CONTROL_GROUP_NOTE）。
 *
 * 旁路原则：本层只读，不改变事件流、不写任何状态；聚合失败不影响主流程。
 */
import type { TraceEvent } from '@dlc/contracts';
import { computeBhsFromEvents } from './bhs.js';
import type { BhsExtractionOptions, BhsInputs } from './bhs.js';

// ===========================================================================
// BHS 序列（双周趋势）
// ===========================================================================

/** BHS 序列单点：一个 trace 的一次 BHS 计算。 */
export interface BhsSeriesPoint {
  traceId: string;
  /** BHS 0-100（computeBhsFromEvents.score） */
  score: number;
  /** 五类扣分输入（Rf/Rb/Rh/S/T），供下钻 */
  inputs: BhsInputs;
  /** 该 trace 最近事件时间（趋势 x 轴；ISO 字符串可直接字典序排序） */
  timestamp: string;
}

/** BHS 序列：按时间序排列的点集 + 汇总。 */
export interface BhsSeries {
  /** 按 timestamp 升序的 BHS 点（无事件 → []） */
  points: BhsSeriesPoint[];
  /** 平均 BHS（无事件 → 0） */
  average: number;
  /** trace 数（= points.length） */
  count: number;
}

/**
 * 按 traceId 分组算 BHS 序列（复用 bhs.ts 的 computeBhsFromEvents）。
 * options 透传给提取器（estimatedSteps / tokenBaseline / tokensPerUnit）。
 */
export function aggregateBhsSeries(events: TraceEvent[], options: BhsExtractionOptions = {}): BhsSeries {
  const byTrace = new Map<string, TraceEvent[]>();
  for (const event of events) {
    const bucket = byTrace.get(event.traceId);
    if (bucket) bucket.push(event);
    else byTrace.set(event.traceId, [event]);
  }

  const points: BhsSeriesPoint[] = [];
  for (const [traceId, traceEvents] of byTrace) {
    const { score, inputs } = computeBhsFromEvents(traceEvents, options);
    points.push({ traceId, score, inputs, timestamp: latestTimestamp(traceEvents) });
  }
  points.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  const count = points.length;
  const average = count === 0 ? 0 : points.reduce((acc, p) => acc + p.score, 0) / count;
  return { points, average, count };
}

// ===========================================================================
// 门禁元指标（gate / human-gate 通过·拦截·标记）
// ===========================================================================

/** 门禁通过/拦截计数（G-06 门禁元指标）。 */
export interface GateCounts {
  /** 自动门禁（gate）：通过（status: pass/passed/ok/success 或缺省） */
  gatePassed: number;
  /** 自动门禁（gate）：拦截（status: block/blocked/fail/failed/error） */
  gateBlocked: number;
  /** 自动门禁（gate）：标记不阻断（status: flag，L3 语义） */
  gateFlagged: number;
  /** 人工门禁（human-gate）：放行（status: done/approve/approved/pass 或缺省） */
  humanApproved: number;
  /** 人工门禁（human-gate）：挂起/打回（needs-review/in-progress/reject/request-changes…） */
  humanBlocked: number;
  /** gate + human-gate 事件总数 */
  total: number;
}

/** 从 gate/human-gate 事件统计通过/拦截计数（只统计明确信号：未标记拦截即视为放行）。 */
export function aggregateGateCounts(events: TraceEvent[]): GateCounts {
  const counts: GateCounts = {
    gatePassed: 0,
    gateBlocked: 0,
    gateFlagged: 0,
    humanApproved: 0,
    humanBlocked: 0,
    total: 0,
  };
  for (const event of events) {
    switch (event.type) {
      case 'gate':
        counts.total += 1;
        if (isBlockStatus(event.status)) counts.gateBlocked += 1;
        else if (isFlagStatus(event.status)) counts.gateFlagged += 1;
        else counts.gatePassed += 1;
        break;
      case 'human-gate':
        counts.total += 1;
        if (isHumanBlockStatus(event.status)) counts.humanBlocked += 1;
        else counts.humanApproved += 1;
        break;
      default:
        break;
    }
  }
  return counts;
}

// ===========================================================================
// 失败模式 Top-N（复用 failure-modes 语义：code / seen / lastSeen）
// ===========================================================================

/** 失败模式聚合条目（与 plugin-runtime FailureMode 对齐的投影：code / seen / lastSeen）。 */
export interface FailureModeAggregate {
  /** 失败模式 code（优先取事件 failure.code；缺省由 type+status 派生，如 GATE_BLOCKED） */
  code: string;
  /** 累计命中次数（同一 code 累加；双周汇总按 seen 排序取 top） */
  seen: number;
  /** 最近一次命中的 ISO 时间戳 */
  lastSeen: string;
  /** 最近一次命中的样例原因/状态（人读解释） */
  reason?: string;
}

/** 事件 → 失败模式（code/reason）；无失败信号 → undefined。 */
function failureModeOf(event: TraceEvent): { code: string; reason?: string } | undefined {
  // 1) 事件运行时携带 failure.code（TraceEvent schema 冻结无该字段，P7 已知 TODO；
  //    真实落地后 failure 事件订阅即据此 record，见 plugin-runtime failure-modes provider 注释）
  const carried = (event as TraceEvent & { failure?: { code?: string } }).failure?.code;
  if (typeof carried === 'string' && carried.trim() !== '') {
    return { code: carried.trim(), reason: event.status };
  }
  // 2) 由 type + status 派生（MVP 简单映射）
  switch (event.type) {
    case 'gate':
      if (isBlockStatus(event.status)) return { code: 'GATE_BLOCKED', reason: event.status };
      return undefined; // flag/pass 非失败
    case 'human-gate': {
      const status = event.status?.toUpperCase();
      if (status === 'REJECT' || status === 'REJECTED') return { code: 'HUMAN_GATE_REJECTED', reason: event.status };
      if (status === 'REQUEST-CHANGES' || status === 'REQUEST_CHANGES') {
        return { code: 'HUMAN_GATE_REQUEST_CHANGES', reason: event.status };
      }
      if (status === 'NEEDS-REVIEW' || status === 'NEEDS_REVIEW') {
        return { code: 'HUMAN_GATE_NEEDS_REVIEW', reason: event.status };
      }
      return undefined; // done/approve/pass 非失败
    }
    case 'stage-end':
      if (isBlockStatus(event.status)) return { code: 'STAGE_FAILED', reason: event.status };
      if (event.status?.toUpperCase() === 'BLOCKED') return { code: 'STAGE_BLOCKED', reason: event.status };
      return undefined;
    case 'tool-call':
      if (isBlockStatus(event.status)) return { code: 'TOOL_CALL_FAILED', reason: event.status };
      return undefined;
    default:
      return undefined;
  }
}

/**
 * 从失败事件聚合 Top-N 失败模式：按 code 分组累计 seen、刷新 lastSeen，
 * 按 seen 降序（同 seen 按 lastSeen 新者优先）取前 topN。
 */
export function aggregateFailureModes(events: TraceEvent[], topN = 10): FailureModeAggregate[] {
  const byCode = new Map<string, { seen: number; lastSeen: string; reason?: string }>();
  for (const event of events) {
    const mode = failureModeOf(event);
    if (mode === undefined) continue;
    const cur = byCode.get(mode.code);
    if (cur === undefined) {
      byCode.set(mode.code, { seen: 1, lastSeen: event.timestamp, reason: mode.reason });
      continue;
    }
    cur.seen += 1;
    if (event.timestamp > cur.lastSeen) {
      cur.lastSeen = event.timestamp;
      if (mode.reason !== undefined) cur.reason = mode.reason;
    }
  }
  return [...byCode.entries()]
    .map(([code, v]) => ({ code, ...v }))
    .sort((a, b) => b.seen - a.seen || b.lastSeen.localeCompare(a.lastSeen))
    .slice(0, Math.max(0, topN));
}

// ===========================================================================
// 接管分栏（ADR-016 P1c）：失败率按 epoch 分两栏——首跑 vs 接管代
// ===========================================================================

/**
 * 单栏（首跑或接管代）的阶段终态计数。
 *
 * 数据源 = `stage-end` 事件（activity 在阶段真正收口时发的那一条；带 epoch）。
 * 接管（epoch>0）的样本单独一栏：机器抖动（崩溃→接管）与「阶段本来跑不好」
 * 不是同一类信号，混在一起会让失败率看板没法读（ADR-016 D1/D8）。
 */
export interface EpochOutcomeBucket {
  /** 该栏的 stage-end 事件总数（样本数） */
  total: number;
  /** 成功（SUCCESS / DONE / COMPLETED） */
  done: number;
  /** 门禁拦截（BLOCKED / GATE_BLOCKED） */
  blocked: number;
  /** 失败（FAILED / ERROR / …非成功非拦截） */
  failed: number;
  /** 失败率 0~1（failed / total，保留 3 位小数；无样本 → 0） */
  failureRate: number;
}

export interface EpochOutcomes {
  /** 首跑（epoch 缺省或 0） */
  firstRun: EpochOutcomeBucket;
  /** 接管代（epoch > 0） */
  takeover: EpochOutcomeBucket;
}

function emptyBucket(): EpochOutcomeBucket {
  return { total: 0, done: 0, blocked: 0, failed: 0, failureRate: 0 };
}

function finalizeBucket(b: EpochOutcomeBucket): EpochOutcomeBucket {
  return { ...b, failureRate: b.total > 0 ? Math.round((b.failed / b.total) * 1000) / 1000 : 0 };
}

/**
 * 把 stage-end 事件按 epoch 分栏（0/缺省 → firstRun；>0 → takeover）。
 *
 * 不数 stage-start、不数 gate 事件：只有 stage-end 是「本次执行」的结果样本；
 * 接管代最终的 stage-end 事件带 epoch>0（activities.ts emit 时从 ctx 透传）。
 * 兼容旧事件（无 epoch）：归 firstRun。
 */
export function aggregateEpochOutcomes(events: TraceEvent[]): EpochOutcomes {
  const firstRun = emptyBucket();
  const takeover = emptyBucket();
  for (const event of events) {
    if (event.type !== 'stage-end') continue;
    const bucket = (event.epoch ?? 0) > 0 ? takeover : firstRun;
    bucket.total += 1;
    const raw = (event.status ?? '').toUpperCase();
    if (raw.includes('BLOCK')) {
      bucket.blocked += 1;
    } else if (raw === 'SUCCESS' || raw === 'DONE' || raw === 'COMPLETED') {
      bucket.done += 1;
    } else if (isBlockStatus(event.status)) {
      bucket.failed += 1;
    } else if (raw !== 'NEEDS-REVIEW' && raw !== 'NEEDS_REVIEW') {
      // 未知非成功状态按失败计（看板宁可保守，不可把失败读成成功）
      bucket.failed += 1;
    }
  }
  return { firstRun: finalizeBucket(firstRun), takeover: finalizeBucket(takeover) };
}

// ===========================================================================
// MetricsSummary（summary 端点聚合摘要）
// ===========================================================================

/** 诊断摘要（来自 ObservabilityImpl.getDiagnostics 的计数投影）。 */
export interface MetricsDiagnostics {
  totalEvents: number;
  validationIssues: number;
  persistenceFailures: number;
  exporterResults: number;
}

/** 度量看板 summary 响应：诊断计数 + 三组聚合摘要。 */
export interface MetricsSummary {
  diagnostics: MetricsDiagnostics;
  bhs: BhsSeries;
  gates: GateCounts;
  failureModes: FailureModeAggregate[];
  /** ADR-016 P1c：失败率按 epoch 分两栏（首跑 / 接管代） */
  epochOutcomes: EpochOutcomes;
  /** 聚合时间戳（ISO） */
  generatedAt: string;
}

/** 组装 summary：diagnostics 缺省时 totalEvents 取事件数、其余取 0。 */
export function buildMetricsSummary(
  events: TraceEvent[],
  diagnostics?: Partial<MetricsDiagnostics>,
): MetricsSummary {
  return {
    diagnostics: {
      totalEvents: diagnostics?.totalEvents ?? events.length,
      validationIssues: diagnostics?.validationIssues ?? 0,
      persistenceFailures: diagnostics?.persistenceFailures ?? 0,
      exporterResults: diagnostics?.exporterResults ?? 0,
    },
    bhs: aggregateBhsSeries(events),
    gates: aggregateGateCounts(events),
    failureModes: aggregateFailureModes(events),
    epochOutcomes: aggregateEpochOutcomes(events),
    generatedAt: new Date().toISOString(),
  };
}

// ===========================================================================
// 三轨度量（G-06 v2）：① AI 产出质量 ② 前后对比 ③ 团队对比
// 零契约变更：MetricsSummary 不扩展，三轨聚合独立输出 ThreeTrackMetrics。
// MVP 数据源仍是 TraceEvent；projectId 缺字段（P7 已知 TODO）时用
// stageId/traceId 前缀或 schemaless group 字段近似分组；对照组数据留集成阶段。
// ===========================================================================

/** 轨道① AI 产出质量：Gate 拒收率 / 返工率 / 边界泄漏。 */
export interface AiOutputQuality {
  /** Gate 总次数（type='gate' 事件数） */
  gateTotal: number;
  /** Gate 拦截次数（status ∈ block/blocked/fail/failed/error/failure） */
  gateBlocked: number;
  /** Gate 拒收率（%）= gateBlocked / gateTotal × 100；无 gate → 0 */
  gateRejectionRate: number;
  /** 返工次数：同一 stageId 多次 stage-start（第 1 次不计，每次重入计 1） */
  reworkCount: number;
  /** 返工率（%）= reworkCount / 总 stage-start 数 × 100；无 stage-start → 0 */
  reworkRate: number;
  /**
   * 边界泄漏率（%）。MVP 恒 0 —— TODO(integration)：需缺陷库数据
   * （postRelease 缺陷 / 总缺陷，baseline-scripts computeDefectLeakage 口径），
   * 集成阶段接入后替换为真实值。
   */
  boundaryLeakage: number;
}

/**
 * 轨道①聚合：Gate 拒收率（block 数 / 总 gate 数）、返工率（同 stageId 多次 stage-start = 返工）、
 * 边界泄漏（TODO 注释：需缺陷库数据，MVP 恒 0）。
 */
export function aggregateAiOutputQuality(events: TraceEvent[]): AiOutputQuality {
  let gateTotal = 0;
  let gateBlocked = 0;
  let totalStageStarts = 0;
  const stageStarts = new Map<string, number>();

  for (const event of events) {
    switch (event.type) {
      case 'gate':
        gateTotal += 1;
        if (isBlockStatus(event.status)) gateBlocked += 1;
        break;
      case 'stage-start': {
        totalStageStarts += 1;
        const stageId = event.stageId ?? '';
        stageStarts.set(stageId, (stageStarts.get(stageId) ?? 0) + 1);
        break;
      }
      default:
        break;
    }
  }

  const reworkCount = [...stageStarts.values()].reduce(
    (acc, count) => acc + Math.max(0, count - 1),
    0,
  );

  return {
    gateTotal,
    gateBlocked,
    gateRejectionRate: percent(gateBlocked, gateTotal),
    reworkCount,
    reworkRate: percent(reworkCount, totalStageStarts),
    // TODO(integration)：边界泄漏需缺陷库数据（postRelease/total，computeDefectLeakage 口径），MVP 恒 0。
    boundaryLeakage: 0,
  };
}

/** 轨道② 前后对比单指标：与 baseline-scripts baselineGrade 同语义（delta / deltaPct / improved）。 */
export interface BeforeAfterMetric {
  /** 指标名（如 bhs / gateRejectionRate / reworkRate / boundaryLeakage） */
  metric: string;
  /** 基线值（接入前快照） */
  baseline: number;
  /** 当前值（接入后快照） */
  current: number;
  /** 前后差 = current - baseline */
  delta: number;
  /** 相对基线变化百分比 = (delta / baseline) × 100；baseline = 0 → 0（除零守卫） */
  deltaPct: number;
  /** 是否改善 = delta < 0（lower-is-better：拒收率/返工率/泄漏率下降即改善，与 baselineGrade 一致） */
  improved: boolean;
}

/** 轨道② 前后对比结果：基线 vs 接入后。 */
export interface BeforeAfterComparison {
  /** 基线、当前双侧都有的指标（按 metric 名升序） */
  metrics: BeforeAfterMetric[];
  /** 仅基线侧存在（接入后已移除）的指标名 */
  removedMetrics: string[];
  /** 仅当前侧新增（基线缺失）的指标名 */
  addedMetrics: string[];
  /** 汇总计数：改善 / 持平 / 回退（= delta < 0 / = 0 / > 0） */
  summary: { improved: number; unchanged: number; regressed: number };
}

/**
 * 轨道②聚合：基线度量快照 vs 当前度量快照，逐指标前后对比。
 * 语义复用 baseline-scripts 的 baselineGrade（delta = current - baseline；
 * deltaPct 除零守卫；improved = delta < 0）。本包为叶子依赖（AT-1 边界），
 * 不 import baseline-scripts，本地实现等价口径。
 */
export function aggregateBeforeAfter(
  baseline: Record<string, number>,
  current: Record<string, number>,
): BeforeAfterComparison {
  const metricNames = new Set([...Object.keys(baseline), ...Object.keys(current)]);
  const metrics: BeforeAfterMetric[] = [];
  const removedMetrics: string[] = [];
  const addedMetrics: string[] = [];

  for (const metric of metricNames) {
    const base = baseline[metric];
    const cur = current[metric];
    if (base === undefined) {
      addedMetrics.push(metric);
      continue;
    }
    if (cur === undefined) {
      removedMetrics.push(metric);
      continue;
    }
    const delta = cur - base;
    const deltaPct = base === 0 ? 0 : (delta / base) * 100;
    metrics.push({ metric, baseline: base, current: cur, delta, deltaPct, improved: delta < 0 });
  }

  metrics.sort((a, b) => a.metric.localeCompare(b.metric));
  removedMetrics.sort();
  addedMetrics.sort();

  let improved = 0;
  let unchanged = 0;
  let regressed = 0;
  for (const m of metrics) {
    if (m.delta < 0) improved += 1;
    else if (m.delta === 0) unchanged += 1;
    else regressed += 1;
  }

  return { metrics, removedMetrics, addedMetrics, summary: { improved, unchanged, regressed } };
}

/** 轨道③ 团队分组规则：MVP 用 stageId/traceId 前缀 + schemaless group 字段近似（projectId 缺字段）。 */
export interface TeamGroupRule {
  /** 团队名（输出 TeamComparisonStats.name，保持 teamGroups 顺序） */
  name: string;
  /** 接入状态标注：true = 已接入 AI，false = 未接入（对照组）；仅标注，不参与计算 */
  aiIntegrated?: boolean;
  /** projectId 前缀（TraceEvent 无 projectId，P7 已知 TODO；集成阶段补字段后生效） */
  projectIdPrefix?: string;
  /** stageId 前缀（如 teamA-requirement / teamA-develop 归属 teamA） */
  stageIdPrefix?: string;
  /** traceId 前缀 */
  traceIdPrefix?: string;
  /** MVP 近似：事件 schemaless 的 group 字段（TraceEvent 无该字段，与集成后 projectId 对齐） */
  group?: string;
}

/** 轨道③ 单团队统计。 */
export interface TeamComparisonStats {
  /** 团队名 */
  name: string;
  /** 接入状态标注（对照分组依据；MVP 仅标注） */
  aiIntegrated?: boolean;
  /** 命中该团队规则的事件数 */
  eventCount: number;
  /** 命中事件的去重 trace 数 */
  traceCount: number;
  /** 平均 BHS（0-100）：命中事件按 trace 分组算分后取均值；无事件 → 0 */
  averageBhs: number;
  /** 命中事件中 type='gate' 数 */
  gateTotal: number;
  /** 命中事件中 Gate 拦截数 */
  gateBlocked: number;
  /** Gate 拒收率（%）= gateBlocked / gateTotal × 100；无 gate → 0 */
  gateRejectionRate: number;
}

/** 轨道③ 团队对比结果。 */
export interface TeamComparisonResult {
  /** 按 teamGroups 顺序的团队统计（空规则 → []） */
  teams: TeamComparisonStats[];
  /** 未命中任何团队规则的事件数（近似分组覆盖率可见性） */
  unassignedEvents: number;
}

/** 事件是否命中团队规则：任一配置维度命中即归属（group 精确 → projectId 前缀 → stageId 前缀 → traceId 前缀）；无配置 → 不命中。 */
function matchesTeamRule(event: TraceEvent, rule: TeamGroupRule): boolean {
  if (rule.group !== undefined) {
    const group = (event as TraceEvent & { group?: unknown }).group;
    if (group === rule.group) return true;
  }
  if (rule.projectIdPrefix !== undefined) {
    const projectId = (event as TraceEvent & { projectId?: unknown }).projectId;
    if (typeof projectId === 'string' && projectId.startsWith(rule.projectIdPrefix)) return true;
  }
  if (rule.stageIdPrefix !== undefined && event.stageId?.startsWith(rule.stageIdPrefix)) return true;
  if (rule.traceIdPrefix !== undefined && event.traceId.startsWith(rule.traceIdPrefix)) return true;
  return false;
}

/**
 * 轨道③聚合：按 teamGroups 规则把事件近似分组（MVP：stageId/traceId 前缀或 group 字段），
 * 每组统计 BHS 均值与 Gate 拒收率（对照组留集成阶段，见 THREE_TRACK_CONTROL_GROUP_NOTE）。
 * 事件按 teamGroups 顺序**首中即归属**（不重复计数）；未命中任何团队的事件计入 unassignedEvents。
 */
export function aggregateTeamComparison(
  events: TraceEvent[],
  teamGroups: TeamGroupRule[] = [],
): TeamComparisonResult {
  const buckets = new Map<string, TraceEvent[]>();
  let unassignedEvents = 0;

  for (const event of events) {
    let owner: string | undefined;
    for (const rule of teamGroups) {
      if (matchesTeamRule(event, rule)) {
        owner = rule.name;
        break;
      }
    }
    if (owner === undefined) {
      unassignedEvents += 1;
      continue;
    }
    const bucket = buckets.get(owner);
    if (bucket) bucket.push(event);
    else buckets.set(owner, [event]);
  }

  const teams: TeamComparisonStats[] = teamGroups.map((rule) => {
    const matched = buckets.get(rule.name) ?? [];
    let gateTotal = 0;
    let gateBlocked = 0;
    for (const event of matched) {
      if (event.type !== 'gate') continue;
      gateTotal += 1;
      if (isBlockStatus(event.status)) gateBlocked += 1;
    }
    return {
      name: rule.name,
      aiIntegrated: rule.aiIntegrated,
      eventCount: matched.length,
      traceCount: new Set(matched.map((e) => e.traceId)).size,
      averageBhs: aggregateBhsSeries(matched).average,
      gateTotal,
      gateBlocked,
      gateRejectionRate: percent(gateBlocked, gateTotal),
    };
  });

  return { teams, unassignedEvents };
}

/** 对照组数据说明（轨道②基线来源 / 轨道③对照组留集成阶段）。 */
export const THREE_TRACK_CONTROL_GROUP_NOTE =
  '对照组数据留集成阶段：未接入团队（aiIntegrated:false）基线采集与历史缺陷库回溯（baseline-scripts 基线策略 A/B）接入后启用；MVP 按 stageId/traceId 前缀或 group 字段近似分组。';

/** 三轨度量聚合结果（G-06 v2）：① 产出质量 ② 前后对比 ③ 团队对比 + 对照组说明。 */
export interface ThreeTrackMetrics {
  /** 轨道①：AI 产出质量（Gate 拒收率 / 返工率 / 边界泄漏） */
  aiOutputQuality: AiOutputQuality;
  /** 轨道②：前后对比（基线 vs 接入后） */
  beforeAfter: BeforeAfterComparison;
  /** 轨道③：团队对比（接入 vs 未接入；MVP 按前缀近似分组） */
  teamComparison: TeamComparisonStats[];
  /** 未命中任何团队规则的事件数 */
  unassignedEvents: number;
  /** 对照组说明（真实对照组数据留集成阶段） */
  controlGroupNote: string;
  /** 聚合时间戳（ISO） */
  generatedAt: string;
}

/** buildThreeTrackMetrics 选项：基线快照 / 当前侧快照覆盖 / 团队分组 / 时间戳注入。 */
export interface BuildThreeTrackMetricsOptions {
  /** 基线度量快照（如 baseline-scripts BaselineFile.metrics）；缺省 {} → 全部指标记 addedMetrics */
  baseline?: Record<string, number>;
  /** 当前侧度量快照覆盖（缺省由 events 计算 bhs / gateRejectionRate / reworkRate / boundaryLeakage） */
  currentMetrics?: Record<string, number>;
  /** 团队分组规则（缺省 → teamComparison 为空、事件全归 unassignedEvents） */
  teamGroups?: TeamGroupRule[];
  /** 聚合时间戳（缺省 now；注入以便确定性单测） */
  generatedAt?: string;
}

/**
 * 三轨度量组装：① 产出质量 + ② 前后对比（默认当前指标集 = bhs / gateRejectionRate /
 * reworkRate / boundaryLeakage）+ ③ 团队对比。MetricsSummary 不扩展（零契约变更）。
 */
export function buildThreeTrackMetrics(
  events: TraceEvent[],
  options: BuildThreeTrackMetricsOptions = {},
): ThreeTrackMetrics {
  const quality = aggregateAiOutputQuality(events);
  const currentMetrics =
    options.currentMetrics ??
    {
      bhs: aggregateBhsSeries(events).average,
      gateRejectionRate: quality.gateRejectionRate,
      reworkRate: quality.reworkRate,
      boundaryLeakage: quality.boundaryLeakage,
    };
  const comparison = aggregateTeamComparison(events, options.teamGroups ?? []);
  return {
    aiOutputQuality: quality,
    beforeAfter: aggregateBeforeAfter(options.baseline ?? {}, currentMetrics),
    teamComparison: comparison.teams,
    unassignedEvents: comparison.unassignedEvents,
    controlGroupNote: THREE_TRACK_CONTROL_GROUP_NOTE,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
  };
}

// ===========================================================================
// 内部工具
// ===========================================================================

/** trace 内最近事件时间（ISO 字典序即时间序；无事件 → 空串） */
function latestTimestamp(events: TraceEvent[]): string {
  let latest = '';
  for (const event of events) {
    if (event.timestamp > latest) latest = event.timestamp;
  }
  return latest;
}

/** 百分比（%）：part/total × 100，clamp [0,100]；total ≤ 0 → 0（除零守卫）。 */
function percent(part: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(100, Math.max(0, (part / total) * 100));
}

const BLOCK_STATUSES = new Set(['BLOCK', 'BLOCKED', 'FAIL', 'FAILED', 'ERROR', 'FAILURE']);

function isBlockStatus(status: string | undefined): boolean {
  return status !== undefined && BLOCK_STATUSES.has(status.toUpperCase());
}

function isFlagStatus(status: string | undefined): boolean {
  return status?.toUpperCase() === 'FLAG';
}

const HUMAN_BLOCK_STATUSES = new Set([
  'NEEDS-REVIEW',
  'NEEDS_REVIEW',
  'IN-PROGRESS',
  'IN_PROGRESS',
  'REJECT',
  'REJECTED',
  'REQUEST-CHANGES',
  'REQUEST_CHANGES',
  'BLOCK',
  'BLOCKED',
  'FAIL',
  'FAILED',
  'ERROR',
]);

function isHumanBlockStatus(status: string | undefined): boolean {
  return status !== undefined && HUMAN_BLOCK_STATUSES.has(status.toUpperCase());
}
