/**
 * BHS 公式（纯函数）+ 事件流 5 类指标提取（MVP 映射）
 */
import { describe, expect, it } from 'vitest';
import type { TraceEvent } from '@dlc/contracts';
import { computeBhs, computeBhsFromEvents, extractBhsInputs } from '../src/index.js';

const TS = '2025-03-14T10:00:00.000Z';

function ev(over: Partial<TraceEvent> & { spanId: string }): TraceEvent {
  return { traceId: 'tr-1', type: 'stage-start', timestamp: TS, ...over };
}

describe('computeBhs（纯函数公式）', () => {
  it('满分基线 100', () => {
    expect(computeBhs({ rf: 0, rb: 0, rh: 0, s: 0, t: 0 })).toBe(100);
  });

  it('五类扣分项各自生效', () => {
    expect(computeBhs({ rf: 1, rb: 0, rh: 0, s: 0, t: 0 })).toBe(85); // Rf -15
    expect(computeBhs({ rf: 0, rb: 1, rh: 0, s: 0, t: 0 })).toBe(80); // Rb -20
    expect(computeBhs({ rf: 0, rb: 0, rh: 1, s: 0, t: 0 })).toBe(70); // Rh -30
    expect(computeBhs({ rf: 0, rb: 0, rh: 0, s: 1, t: 0 })).toBe(95); // S -5
    expect(computeBhs({ rf: 0, rb: 0, rh: 0, s: 0, t: 1 })).toBe(98); // T -2
  });

  it('组合扣分线性累加', () => {
    // 100 - (1*15 + 2*20 + 1*30 + 3*5 + 4*2) = 100 - (15+40+30+15+8) = 100 - 108 → clamp 0
    expect(computeBhs({ rf: 1, rb: 2, rh: 1, s: 3, t: 4 })).toBe(0);
    // 100 - (1*15 + 1*20 + 0 + 2*5 + 1*2) = 100 - 47 = 53
    expect(computeBhs({ rf: 1, rb: 1, rh: 0, s: 2, t: 1 })).toBe(53);
  });

  it('扣分超 100 → clamp 到 0', () => {
    expect(computeBhs({ rf: 10, rb: 10, rh: 10, s: 10, t: 10 })).toBe(0);
  });
});

describe('extractBhsInputs（事件流 → 5 类指标，MVP 映射）', () => {
  it('干净执行：无回退、步数不超预估、token 低于基线 → 全 0', () => {
    const events = [
      ev({ spanId: 's1', type: 'stage-start', stageId: 'req' }),
      ev({ spanId: 'tc1', type: 'tool-call', parentSpanId: 's1', stageId: 'req', metrics: { tokens: 100 } }),
      ev({ spanId: 's1e', type: 'stage-end', parentSpanId: 's1', stageId: 'req', status: 'SUCCESS' }),
    ];
    // actualSteps = stage-start 1 + tool-call 1 = 2；预估 = 去重 stage 1 + 1 = 2 → S=0
    expect(extractBhsInputs(events, { tokenBaseline: 500 })).toEqual({ rf: 0, rb: 0, rh: 0, s: 0, t: 0 });
  });

  it('Rf：同一 stage 再次进入 → 每次重入计 1（方案切回）', () => {
    const events = [
      ev({ spanId: 's1', type: 'stage-start', stageId: 'req' }),
      ev({ spanId: 's1e', type: 'stage-end', parentSpanId: 's1', stageId: 'req' }),
      ev({ spanId: 's2', type: 'stage-start', stageId: 'req' }), // 第 2 次进入 req
      ev({ spanId: 's3', type: 'stage-start', stageId: 'req' }), // 第 3 次进入 req
    ];
    const inputs = extractBhsInputs(events);
    expect(inputs.rf).toBe(2);
  });

  it('Rb：stage-end 状态 FAILED/ERROR → 实现回退计数', () => {
    const events = [
      ev({ spanId: 's1', type: 'stage-start', stageId: 'dev' }),
      ev({ spanId: 's1e', type: 'stage-end', parentSpanId: 's1', stageId: 'dev', status: 'FAILED' }),
      ev({ spanId: 's2', type: 'stage-start', stageId: 'dev' }),
      ev({ spanId: 's2e', type: 'stage-end', parentSpanId: 's2', stageId: 'dev', status: 'SUCCESS' }),
    ];
    expect(extractBhsInputs(events).rb).toBe(1);
  });

  it('Rh：tool-call 状态 error/failed → 幻觉回退计数（大小写不敏感）', () => {
    const events = [
      ev({ spanId: 's1', type: 'stage-start', stageId: 'req' }),
      ev({ spanId: 'tc1', type: 'tool-call', parentSpanId: 's1', status: 'error' }),
      ev({ spanId: 'tc2', type: 'tool-call', parentSpanId: 's1', status: 'FAILED' }),
      ev({ spanId: 'tc3', type: 'tool-call', parentSpanId: 's1', status: 'ok' }),
    ];
    const inputs = extractBhsInputs(events);
    expect(inputs.rh).toBe(2);
  });

  it('S：实际步数超预估 → 超出部分；estimatedSteps 可配置', () => {
    // actualSteps = 2 stage-start + 3 tool-call = 5；预估默认 = 去重 stage 数 2 + 1 = 3 → S=2
    const events = [
      ev({ spanId: 'a', type: 'stage-start', stageId: 'req' }),
      ev({ spanId: 'b', type: 'stage-start', stageId: 'arch' }),
      ev({ spanId: 'c', type: 'tool-call', parentSpanId: 'a' }),
      ev({ spanId: 'd', type: 'tool-call', parentSpanId: 'a' }),
      ev({ spanId: 'e', type: 'tool-call', parentSpanId: 'b' }),
    ];
    expect(extractBhsInputs(events).s).toBe(2);
    expect(extractBhsInputs(events, { estimatedSteps: 5 }).s).toBe(0);
  });

  it('T：token 超基线 → 每 tokensPerUnit 计 1 单位', () => {
    const events = [
      ev({ spanId: 'a', type: 'stage-start', stageId: 'req' }),
      ev({ spanId: 'b', type: 'tool-call', parentSpanId: 'a', metrics: { tokens: 1500 } }),
      ev({ spanId: 'c', type: 'tool-call', parentSpanId: 'a', metrics: { tokens: 900 } }),
    ];
    // total 2400；基线 500 → 超出 1900 → ceil(1900/1000)=2
    expect(extractBhsInputs(events, { tokenBaseline: 500 }).t).toBe(2);
    // 基线高于 total → 0
    expect(extractBhsInputs(events, { tokenBaseline: 3000 }).t).toBe(0);
    // 默认基线 0：ceil(2400/1000)=3
    expect(extractBhsInputs(events).t).toBe(3);
  });

  it('computeBhsFromEvents 一步到位', () => {
    const events = [
      ev({ spanId: 's1', type: 'stage-start', stageId: 'req' }),
      ev({ spanId: 's1e', type: 'stage-end', parentSpanId: 's1', stageId: 'req', status: 'FAILED' }),
    ];
    const { score, inputs } = computeBhsFromEvents(events);
    // rb=1 → -20；actual=1, est=2 → s=0；score=80
    expect(inputs.rb).toBe(1);
    expect(score).toBe(80);
  });
});
