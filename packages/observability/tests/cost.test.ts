/**
 * 成本治理闭环（B4：F-701~F-704）：
 * - token 基础：sumTokens / tokensByTrace / costByTrace（P7 已有）
 * - F-701 费用记录：token → { tokens, costUsd }（单位成本可配 + env 默认）
 * - F-702 成本归因：按 traceId 归因
 * - F-703 软阈值提醒：累计 ≥ 软阈值（默认 硬阈值 × 0.8）→ breach + message
 * - F-704 硬阈值自动暂停：超支产 PauseCommand / 未超支 null（只产出不执行）
 * - CostGovernor：组合记录→归因→阈值判定→暂停命令（最小累计状态）
 */
import { describe, expect, it } from 'vitest';
import type { TraceEvent } from '@dlc/contracts';
import type { PauseCommand } from '@dlc/contracts-internal';
import {
  DEFAULT_TOKEN_COST_USD_PER_1K,
  SOFT_THRESHOLD_RATIO,
  attributeCost,
  checkHardThreshold,
  checkSoftThreshold,
  costByTrace,
  recordTokenCost,
  resolveUnitCostUsdPer1k,
  softLimitFromHard,
  sumTokens,
  tokensByTrace,
  tokensByTeam,
  CostGovernor,
} from '../src/index.js';

const TS = '2025-03-14T10:00:00.000Z';

function ev(over: Partial<TraceEvent> & { spanId: string }): TraceEvent {
  return { traceId: 'tr-1', type: 'stage-start', timestamp: TS, ...over };
}

describe('token 成本归因（P7 基础）', () => {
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

describe('F-701 费用记录 recordTokenCost', () => {
  it('token → 费用换算（costUsd = tokens/1000 × 单位成本）', () => {
    expect(recordTokenCost(1000, 0.002)).toEqual({ tokens: 1000, costUsd: 0.002 });
    expect(recordTokenCost(2500, 0.003)).toEqual({ tokens: 2500, costUsd: 0.0075 });
    expect(recordTokenCost(0, 0.002)).toEqual({ tokens: 0, costUsd: 0 });
  });

  it('非法 token 数（负数/NaN）按 0，不产出负成本', () => {
    expect(recordTokenCost(-100, 0.002)).toEqual({ tokens: 0, costUsd: 0 });
    expect(recordTokenCost(Number.NaN, 0.002)).toEqual({ tokens: 0, costUsd: 0 });
  });

  it('单位成本缺省：env DLC_TOKEN_COST_USD_PER_1K，缺省回落占位常量', () => {
    const original = process.env.DLC_TOKEN_COST_USD_PER_1K;
    try {
      delete process.env.DLC_TOKEN_COST_USD_PER_1K;
      expect(resolveUnitCostUsdPer1k()).toBe(DEFAULT_TOKEN_COST_USD_PER_1K);

      process.env.DLC_TOKEN_COST_USD_PER_1K = '0.15';
      expect(resolveUnitCostUsdPer1k()).toBe(0.15);
      expect(recordTokenCost(1000)).toEqual({ tokens: 1000, costUsd: 0.15 });

      process.env.DLC_TOKEN_COST_USD_PER_1K = 'abc'; // 非法 → 回落占位
      expect(resolveUnitCostUsdPer1k()).toBe(DEFAULT_TOKEN_COST_USD_PER_1K);
    } finally {
      if (original === undefined) delete process.env.DLC_TOKEN_COST_USD_PER_1K;
      else process.env.DLC_TOKEN_COST_USD_PER_1K = original;
    }
  });
});

describe('F-702 成本归因 attributeCost', () => {
  it('按 traceId 归因 {tokens, costUsd}，缺失 tokens 按 0', () => {
    const events = [
      ev({ spanId: 'a', traceId: 'tr-1', metrics: { tokens: 2000 } }),
      ev({ spanId: 'b', traceId: 'tr-1', metrics: { tokens: 1000 } }),
      ev({ spanId: 'c', traceId: 'tr-2', metrics: { tokens: 500 } }),
      ev({ spanId: 'd', traceId: 'tr-3' }), // 无 tokens
    ];
    expect(attributeCost(events, 0.002)).toEqual({
      'tr-1': { tokens: 3000, costUsd: 0.006 },
      'tr-2': { tokens: 500, costUsd: 0.001 },
      'tr-3': { tokens: 0, costUsd: 0 },
    });
  });

  it('空事件集 → 空归因', () => {
    expect(attributeCost([])).toEqual({});
  });
});

describe('F-703 软阈值提醒 checkSoftThreshold', () => {
  it('累计 ≥ 软阈值 → breach + 提醒文案', () => {
    const r = checkSoftThreshold(8, 8);
    expect(r.breach).toBe(true);
    expect(r.message).toContain('soft budget threshold reached');
    expect(r.message).toContain('8.0000');
  });

  it('累计 < 软阈值 → breach false 且无 message', () => {
    const r = checkSoftThreshold(7.99, 8);
    expect(r.breach).toBe(false);
    expect(r.message).toBeUndefined();
  });

  it('软阈值默认 = 硬阈值 × 0.8', () => {
    expect(SOFT_THRESHOLD_RATIO).toBe(0.8);
    expect(softLimitFromHard(10)).toBe(8);
    // 恰好等于 80% 硬阈值即触发
    expect(checkSoftThreshold(8, softLimitFromHard(10)).breach).toBe(true);
  });
});

describe('F-704 硬阈值自动暂停 checkHardThreshold', () => {
  it('超支 → 产出 PauseCommand（action=pause + 原因，含 projectId/stageId）', () => {
    const cmd: PauseCommand | null = checkHardThreshold(10, 10, { projectId: 'p-1', stageId: 'develop' });
    expect(cmd).not.toBeNull();
    expect(cmd).toMatchObject({
      projectId: 'p-1',
      stageId: 'develop',
      action: 'pause',
    });
    expect(cmd?.reason).toContain('hard budget exceeded');
  });

  it('未超支 → 返回 null', () => {
    expect(checkHardThreshold(9.99, 10, { projectId: 'p-1', stageId: 'develop' })).toBeNull();
  });

  it('不执行暂停：只产出命令对象，不触碰任何流程状态（纯函数无副作用）', () => {
    const cmd = checkHardThreshold(12, 10, { projectId: 'p-1', stageId: 'requirement' });
    expect(cmd?.action).toBe('pause');
    // 命令是普通对象，等待 orc-flow 状态守卫执行
    expect(typeof cmd?.projectId).toBe('string');
    expect(typeof cmd?.stageId).toBe('string');
  });
});

describe('CostGovernor 组合流程（F-701→F-704）', () => {
  it('单批评估：记录 + 归因 + 软阈值 + 硬阈值全链路', () => {
    const gov = new CostGovernor({ unitCostUsdPer1k: 0.002, hardLimitUsd: 10 });
    const events = [
      ev({ spanId: 'a', traceId: 'tr-1', metrics: { tokens: 1_000 } }),
      ev({ spanId: 'b', traceId: 'tr-1', metrics: { tokens: 1_000 } }),
    ];
    const r = gov.evaluate(events, { projectId: 'p-1', stageId: 'develop' });

    expect(r.tokens).toBe(2000); // F-701 记录
    expect(r.costUsd).toBe(0.004);
    expect(r.accruedUsd).toBe(0.004);
    expect(r.byTrace).toEqual({ 'tr-1': { tokens: 2000, costUsd: 0.004 } }); // F-702 归因
    expect(r.soft.breach).toBe(false); // F-703 未到软阈值（8）
    expect(r.pauseCommand).toBeNull(); // F-704 未到硬阈值（10）
  });

  it('软阈值默认 = 硬阈值 × 0.8，跨批累计触发提醒', () => {
    const gov = new CostGovernor({ unitCostUsdPer1k: 0.002, hardLimitUsd: 10 }); // soft 自动 = 8
    // 累计 4000 token = $0.008，远低于 soft 8 —— 用大 token 数快速推进
    gov.evaluate([ev({ spanId: 'a', metrics: { tokens: 3_900_000 } })], { projectId: 'p-1', stageId: 'develop' });
    const r = gov.evaluate([ev({ spanId: 'b', metrics: { tokens: 200_000 } })], {
      projectId: 'p-1',
      stageId: 'develop',
    });
    expect(r.accruedUsd).toBe(8.2); // (3.9M + 0.2M)/1000 × 0.002 = 8.2
    expect(r.soft.breach).toBe(true); // 8.2 ≥ 8（80% × 10）
    expect(r.soft.message).toContain('soft budget threshold reached');
    expect(r.pauseCommand).toBeNull(); // 仍未到硬阈值
  });

  it('硬阈值超支 → 产出 PauseCommand（累计口径），未超支 null', () => {
    const gov = new CostGovernor({ unitCostUsdPer1k: 0.002, hardLimitUsd: 10 });
    gov.evaluate([ev({ spanId: 'a', metrics: { tokens: 5_000_000 } })], { projectId: 'p-1', stageId: 'develop' });
    const r = gov.evaluate([ev({ spanId: 'b', metrics: { tokens: 100_000 } })], {
      projectId: 'p-1',
      stageId: 'develop',
    });
    // 累计 5.1M tokens → $10.2 ≥ 10
    expect(r.accruedUsd).toBe(10.2);
    const cmd: PauseCommand | null = r.pauseCommand;
    expect(cmd).not.toBeNull();
    expect(cmd).toMatchObject({
      projectId: 'p-1',
      stageId: 'develop',
      action: 'pause',
    });
    expect(cmd?.reason).toContain('hard budget exceeded');
    expect(r.soft.breach).toBe(true); // 10.2 ≥ 8 同时触发软阈值
  });

  it('显式注入软/硬阈值与单位成本，覆盖默认', () => {
    const gov = new CostGovernor({
      unitCostUsdPer1k: 0.001,
      hardLimitUsd: 100,
      softLimitUsd: 50, // 显式软阈值，不走 0.8× 默认
    });
    const r = gov.evaluate([ev({ spanId: 'a', metrics: { tokens: 50_000_000 } })], {
      projectId: 'p-1',
      stageId: 'test',
    });
    expect(r.costUsd).toBe(50); // 5e7/1000 × 0.001
    expect(r.soft.breach).toBe(true); // 50 ≥ 50
    expect(r.pauseCommand).toBeNull(); // 50 < 100
  });

  it('reset 清空累计（新任务周期）', () => {
    const gov = new CostGovernor({ unitCostUsdPer1k: 0.002, hardLimitUsd: 10 });
    gov.evaluate([ev({ spanId: 'a', metrics: { tokens: 5_000_000 } })], { projectId: 'p-1', stageId: 'develop' });
    gov.reset();
    const r = gov.evaluate([ev({ spanId: 'b', metrics: { tokens: 100 } })], {
      projectId: 'p-1',
      stageId: 'develop',
    });
    expect(r.accruedTokens).toBe(100);
    expect(r.accruedUsd).toBe(0.0002);
    expect(r.pauseCommand).toBeNull();
  });

  it('未配置硬阈值 → pauseCommand 恒 null、软阈值不触发', () => {
    const gov = new CostGovernor({ unitCostUsdPer1k: 0.002 }); // 无 hardLimit
    const r = gov.evaluate([ev({ spanId: 'a', metrics: { tokens: 1_000_000 } })], {
      projectId: 'p-1',
      stageId: 'develop',
    });
    expect(r.costUsd).toBe(2);
    expect(r.soft.breach).toBe(false);
    expect(r.pauseCommand).toBeNull();
  });
});

describe('tokensByTeam（团队归因）', () => {
  it('按 projectId → 团队聚合；未挂团队/无 projectId 归孤儿桶', () => {
    const events = [
      ev({ spanId: 'a', projectId: 'p1', metrics: { tokens: 1000 } }),
      ev({ spanId: 'b', projectId: 'p1', metrics: { tokens: 500 } }),
      ev({ spanId: 'c', projectId: 'p2', metrics: { tokens: 700 } }),
      ev({ spanId: 'd', projectId: 'p3', metrics: { tokens: 300 } }), // p3 无团队
      ev({ spanId: 'e', metrics: { tokens: 100 } }), // 无 projectId
    ];
    expect(tokensByTeam(events, { p1: '机票团队', p2: '酒店团队' })).toEqual({
      机票团队: 1500,
      酒店团队: 700,
      '(未归团队)': 400,
    });
  });
});
