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
 * v1 范围：单轨度量（全量事件流聚合）。三轨度量（AI 产出质量 / 前后对比 / 团队对比）
 * 与对照组数据在集成阶段接入（TraceEvent 补 projectId 字段后可按项目/团队过滤）。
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
    generatedAt: new Date().toISOString(),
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
