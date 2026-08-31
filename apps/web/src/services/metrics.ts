/**
 * 度量看板 API 封装（对应 @dlc/api 的 /api/v1/metrics/* 路由）。
 *
 * G-06 度量看板 v1：双周趋势（BHS）/ 门禁元指标 / 失败模式 Top-N。
 * 类型与后端 @dlc/observability/src/metrics.ts 对齐，但不 import 后端包
 * （前端与后端 monorepo 包解耦，契约变更时人工同步，见 services/typings.d.ts 说明）。
 */
import dlcRequest from '@/utils/request';

/** BHS 五类扣分输入（行业命名对齐 DeepEval/RAGAS，见 observability/src/bhs.ts）。 */
export interface BhsInputs {
  /** 语义回退（Plan Adherence / Loop Detection） */
  planAdherence: number;
  /** 实现回退（Tool Repetition / Rework） */
  toolRepetition: number;
  /** 幻觉回退（Tool-level Hallucination） */
  toolHallucination: number;
  /** 冗余步数（Step Efficiency） */
  stepEfficiency: number;
  /** Token 异常消耗（Token Usage Anomaly） */
  tokenAnomaly: number;
}

/** BHS 序列单点：一个 trace 的一次 BHS 计算。 */
export interface BhsSeriesPoint {
  traceId: string;
  /** BHS 0-100 */
  score: number;
  inputs: BhsInputs;
  /** 该 trace 最近事件时间（趋势 x 轴） */
  timestamp: string;
}

/** BHS 序列：按时间序排列的点集 + 汇总。 */
export interface BhsSeries {
  points: BhsSeriesPoint[];
  average: number;
  count: number;
}

/** 门禁通过/拦截计数（gate 自动门禁 / human-gate 人工门禁）。 */
export interface GateCounts {
  gatePassed: number;
  gateBlocked: number;
  gateFlagged: number;
  humanApproved: number;
  humanBlocked: number;
  total: number;
}

/** 失败模式聚合条目（code / seen / lastSeen，按 seen 降序的 Top-N）。 */
export interface FailureModeAggregate {
  code: string;
  seen: number;
  lastSeen: string;
  reason?: string;
}

/** 失败模式 code → 中文文案（BHS 五类扣分/门禁规则代码；未知 code 前端原样展示）。 */
export const FAILURE_MODE_LABELS: Record<string, string> = {
  planAdherence: '语义回退',
  toolRepetition: '实现回退',
  toolHallucination: '幻觉回退',
  stepEfficiency: '冗余步数',
  tokenAnomaly: 'Token 异常',
};

/** 诊断摘要（观测诊断计数投影）。 */
export interface MetricsDiagnostics {
  totalEvents: number;
  validationIssues: number;
  persistenceFailures: number;
  exporterResults: number;
}

/** 度量看板 summary 响应。 */
export interface MetricsSummary {
  diagnostics: MetricsDiagnostics;
  bhs: BhsSeries;
  gates: GateCounts;
  failureModes: FailureModeAggregate[];
  generatedAt: string;
}

/** GET /api/v1/metrics/summary：诊断计数 + 聚合摘要（一屏拉全，页面主数据）。 */
export function getMetricsSummary(): Promise<MetricsSummary> {
  return dlcRequest<MetricsSummary>('/api/v1/metrics/summary', { method: 'GET' });
}

/** GET /api/v1/metrics/bhs?projectId=：BHS 序列（v1 projectId 为扩展点，可省）。 */
export function getBhsSeries(projectId?: string): Promise<BhsSeries> {
  const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  return dlcRequest<BhsSeries>(`/api/v1/metrics/bhs${qs}`, { method: 'GET' });
}

/** GET /api/v1/metrics/gates?projectId=：门禁通过/拦截计数。 */
export function getGateCounts(projectId?: string): Promise<GateCounts> {
  const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  return dlcRequest<GateCounts>(`/api/v1/metrics/gates${qs}`, { method: 'GET' });
}

/** GET /api/v1/metrics/failure-modes?topN=：失败模式 Top-N（缺省 10）。 */
export function getFailureModes(topN = 10): Promise<FailureModeAggregate[]> {
  return dlcRequest<FailureModeAggregate[]>(`/api/v1/metrics/failure-modes?topN=${topN}`, {
    method: 'GET',
  });
}
