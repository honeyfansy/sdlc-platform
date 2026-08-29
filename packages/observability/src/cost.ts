/**
 * M-XCUT-01 观测横切 — 成本归因（最小）
 *
 * 从 TraceEvent.metrics.tokens 累加 token 数，按 traceId 汇总；
 * estimatedCostUsd 用每百万 token 单价换算（输入 token 口径，MVP 简化）。
 */
import type { TraceEvent } from '@dlc/contracts';

/** 累加全部事件的 token 数（无 metrics.tokens 按 0） */
export function sumTokens(events: TraceEvent[]): number {
  return events.reduce((acc, event) => acc + (event.metrics?.tokens ?? 0), 0);
}

/** 按 traceId 汇总 token 数 */
export function tokensByTrace(events: TraceEvent[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const event of events) {
    out[event.traceId] = (out[event.traceId] ?? 0) + (event.metrics?.tokens ?? 0);
  }
  return out;
}

export interface CostBreakdown {
  traceId: string;
  tokens: number;
  /** 估算成本 USD（pricePerMToken = 每百万 token 单价） */
  estimatedCostUsd: number;
}

export function costByTrace(events: TraceEvent[], pricePerMToken: number): CostBreakdown[] {
  const byTrace = tokensByTrace(events);
  return Object.entries(byTrace).map(([traceId, tokens]) => ({
    traceId,
    tokens,
    estimatedCostUsd: (tokens / 1_000_000) * pricePerMToken,
  }));
}
