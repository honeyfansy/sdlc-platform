/**
 * 成本归因（最小）：metrics.tokens 累加 + 按 traceId 汇总 + 单价换算
 */
import { describe, expect, it } from 'vitest';
import type { TraceEvent } from '@dlc/contracts';
import { costByTrace, sumTokens, tokensByTrace } from '../src/index.js';

const TS = '2025-03-14T10:00:00.000Z';

function ev(over: Partial<TraceEvent> & { spanId: string }): TraceEvent {
  return { traceId: 'tr-1', type: 'stage-start', timestamp: TS, ...over };
}

describe('token 成本归因', () => {
  it('sumTokens：累加 metrics.tokens，缺失按 0', () => {
    const events = [
      ev({ spanId: 'a', metrics: { tokens: 1200 } }),
      ev({ spanId: 'b', metrics: { tokens: 300 } }),
      ev({ spanId: 'c' }), // 无 tokens
    ];
    expect(sumTokens(events)).toBe(1500);
    expect(sumTokens([])).toBe(0);
  });

  it('tokensByTrace：按 traceId 汇总', () => {
    const events = [
      ev({ spanId: 'a', traceId: 'tr-1', metrics: { tokens: 1000 } }),
      ev({ spanId: 'b', traceId: 'tr-1', metrics: { tokens: 500 } }),
      ev({ spanId: 'c', traceId: 'tr-2', metrics: { tokens: 700 } }),
    ];
    expect(tokensByTrace(events)).toEqual({ 'tr-1': 1500, 'tr-2': 700 });
  });

  it('costByTrace：每百万 token 单价换算 USD', () => {
    const events = [
      ev({ spanId: 'a', traceId: 'tr-1', metrics: { tokens: 1_000_000 } }),
      ev({ spanId: 'b', traceId: 'tr-2', metrics: { tokens: 500_000 } }),
    ];
    const costs = costByTrace(events, 0.15);
    expect(costs).toEqual([
      { traceId: 'tr-1', tokens: 1_000_000, estimatedCostUsd: 0.15 },
      { traceId: 'tr-2', tokens: 500_000, estimatedCostUsd: 0.075 },
    ]);
  });
});
