/**
 * BHS 公式（纯函数，行业命名）+ 事件流 5 类指标提取（MVP 映射）
 * 维度：planAdherence / toolRepetition / toolHallucination / stepEfficiency / tokenAnomaly
 */
import { describe, expect, it } from 'vitest';
import type { TraceEvent } from '@dlc/contracts';
import {
  computeBhs,
  computeBhsFromEvents,
  computeDimensions,
  DEFAULT_BHS_WEIGHTS,
  extractBhsInputs,
  type BhsInputs,
} from '../src/index.js';

const TS = '2025-03-14T10:00:00.000Z';

function ev(over: Partial<TraceEvent> & { spanId: string }): TraceEvent {
  return { traceId: 'tr-1', type: 'stage-start', timestamp: TS, ...over };
}

/** 全 0 扣分的行业命名输入（其余用例基于它只改单维度）。 */
const ZERO: BhsInputs = {
  planAdherence: 0,
  toolRepetition: 0,
  toolHallucination: 0,
  stepEfficiency: 0,
  tokenAnomaly: 0,
};
const withDim = (over: Partial<BhsInputs>): BhsInputs => ({ ...ZERO, ...over });

describe('DEFAULT_BHS_WEIGHTS（默认权重沿用 15/20/30/5/2）', () => {
  it('五项默认权重', () => {
    expect(DEFAULT_BHS_WEIGHTS).toEqual({
      planAdherence: 15,
      toolRepetition: 20,
      toolHallucination: 30,
      stepEfficiency: 5,
      tokenAnomaly: 2,
    });
  });
});

describe('computeBhs（纯函数公式，总分，默认权重）', () => {
  it('满分基线 100', () => {
    expect(computeBhs(ZERO)).toBe(100);
  });

  it('五类扣分项各自生效', () => {
    expect(computeBhs(withDim({ planAdherence: 1 }))).toBe(85); // planAdherence -15
    expect(computeBhs(withDim({ toolRepetition: 1 }))).toBe(80); // toolRepetition -20
    expect(computeBhs(withDim({ toolHallucination: 1 }))).toBe(70); // toolHallucination -30
    expect(computeBhs(withDim({ stepEfficiency: 1 }))).toBe(95); // stepEfficiency -5
    expect(computeBhs(withDim({ tokenAnomaly: 1 }))).toBe(98); // tokenAnomaly -2
  });

  it('组合扣分线性累加', () => {
    // 100 - (1*15 + 2*20 + 1*30 + 3*5 + 4*2) = 100 - 108 → clamp 0
    expect(
      computeBhs(
        withDim({ planAdherence: 1, toolRepetition: 2, toolHallucination: 1, stepEfficiency: 3, tokenAnomaly: 4 }),
      ),
    ).toBe(0);
    // 100 - (1*15 + 1*20 + 0 + 2*5 + 1*2) = 100 - 47 = 53
    expect(computeBhs(withDim({ planAdherence: 1, toolRepetition: 1, stepEfficiency: 2, tokenAnomaly: 1 }))).toBe(53);
  });

  it('扣分超 100 → clamp 到 0', () => {
    expect(
      computeBhs(
        withDim({ planAdherence: 10, toolRepetition: 10, toolHallucination: 10, stepEfficiency: 10, tokenAnomaly: 10 }),
      ),
    ).toBe(0);
  });

  it('向后兼容：旧缩写 rf/rb/rh/s/t 仍可作入参（deprecated 别名），结果一致', () => {
    expect(computeBhs({ rf: 0, rb: 0, rh: 0, s: 0, t: 0 })).toBe(100);
    // 旧调用 computeBhs(inputs)（权重默认沿用）仍工作：rf:1 ↔ planAdherence:1
    expect(computeBhs({ rf: 1, rb: 0, rh: 0, s: 0, t: 0 })).toBe(85);
    expect(computeBhs({ rf: 1, rb: 1, rh: 0, s: 2, t: 1 })).toBe(53);
  });
});

describe('computeBhs（可配置权重）', () => {
  it('权重部分覆盖：只改一个维度，其余沿用默认', () => {
    // 默认 15 → 85；权重 50 → 50
    expect(computeBhs(withDim({ planAdherence: 1 }), { planAdherence: 50 })).toBe(50);
    // 组合：toolHallucination 默认 30 + stepEfficiency 自定义 10 → 100 - (30 + 2*10) = 50
    expect(computeBhs(withDim({ toolHallucination: 1, stepEfficiency: 2 }), { stepEfficiency: 10 })).toBe(50);
  });

  it('权重为 0 → 该维度不扣分', () => {
    expect(computeBhs(withDim({ tokenAnomaly: 2 }), { tokenAnomaly: 0 })).toBe(100);
  });

  it('全量自定义权重', () => {
    const w = {
      planAdherence: 10,
      toolRepetition: 10,
      toolHallucination: 10,
      stepEfficiency: 10,
      tokenAnomaly: 10,
    };
    // 每维各 1 次 → 100 - 5*10 = 50
    expect(
      computeBhs(
        withDim({ planAdherence: 1, toolRepetition: 1, toolHallucination: 1, stepEfficiency: 1, tokenAnomaly: 1 }),
        w,
      ),
    ).toBe(50);
  });

  it('不传权重 = 传空对象 = 默认权重（向后兼容）', () => {
    const inputs = withDim({ planAdherence: 1 });
    expect(computeBhs(inputs)).toBe(computeBhs(inputs, {}));
    expect(computeBhs(inputs)).toBe(85);
  });
});

describe('computeDimensions（五独立分，0-100，不带权重）', () => {
  it('全 0 扣分 → 五维全 100', () => {
    expect(computeDimensions(ZERO)).toEqual({
      planAdherence: 100,
      toolRepetition: 100,
      toolHallucination: 100,
      stepEfficiency: 100,
      tokenAnomaly: 100,
    });
  });

  it('各维度独立：只影响自身', () => {
    expect(computeDimensions(withDim({ planAdherence: 1 }))).toEqual({
      planAdherence: 99,
      toolRepetition: 100,
      toolHallucination: 100,
      stepEfficiency: 100,
      tokenAnomaly: 100,
    });
    expect(computeDimensions(withDim({ tokenAnomaly: 3 })).tokenAnomaly).toBe(97);
  });

  it('扣分 ≥ 100 → 该维度 clamp 到 0', () => {
    expect(computeDimensions(withDim({ toolRepetition: 150 })).toolRepetition).toBe(0);
  });

  it('维度分不带权重：同一扣分次数下不受自定义权重影响', () => {
    expect(computeDimensions(withDim({ toolHallucination: 2 })).toolHallucination).toBe(98);
  });

  it('向后兼容：旧缩写入参同样出五独立分', () => {
    expect(computeDimensions({ rf: 1, rb: 0, rh: 0, s: 0, t: 0 }).planAdherence).toBe(99);
  });
});

describe('extractBhsInputs（事件流 → 5 类指标，MVP 映射，行业命名）', () => {
  it('干净执行：无回退、步数不超预估、token 低于基线 → 全 0', () => {
    const events = [
      ev({ spanId: 's1', type: 'stage-start', stageId: 'requirement' }),
      ev({ spanId: 'tc1', type: 'tool-call', parentSpanId: 's1', stageId: 'requirement', metrics: { tokens: 100 } }),
      ev({ spanId: 's1e', type: 'stage-end', parentSpanId: 's1', stageId: 'requirement', status: 'SUCCESS' }),
    ];
    // actualSteps = stage-start 1 + tool-call 1 = 2；预估 = 去重 stage 1 + 1 = 2 → stepEfficiency=0
    expect(extractBhsInputs(events, { tokenBaseline: 500 })).toEqual(ZERO);
  });

  it('输出仅行业命名（无旧缩写 rf/rb/rh/s/t）', () => {
    const inputs = extractBhsInputs([]);
    expect(inputs).toEqual(ZERO);
    expect(inputs).not.toHaveProperty('rf');
    expect(inputs).not.toHaveProperty('rb');
    expect(inputs).not.toHaveProperty('rh');
    expect(inputs).not.toHaveProperty('s');
    expect(inputs).not.toHaveProperty('t');
  });

  it('planAdherence：同一 stage 再次进入 → 每次重入计 1（方案切回 / loop）', () => {
    const events = [
      ev({ spanId: 's1', type: 'stage-start', stageId: 'requirement' }),
      ev({ spanId: 's1e', type: 'stage-end', parentSpanId: 's1', stageId: 'requirement' }),
      ev({ spanId: 's2', type: 'stage-start', stageId: 'requirement' }), // 第 2 次进入 requirement
      ev({ spanId: 's3', type: 'stage-start', stageId: 'requirement' }), // 第 3 次进入 requirement
    ];
    const inputs = extractBhsInputs(events);
    expect(inputs.planAdherence).toBe(2);
  });

  it('toolRepetition：stage-end 状态 FAILED/ERROR → 实现回退计数', () => {
    const events = [
      ev({ spanId: 's1', type: 'stage-start', stageId: 'develop' }),
      ev({ spanId: 's1e', type: 'stage-end', parentSpanId: 's1', stageId: 'develop', status: 'FAILED' }),
      ev({ spanId: 's2', type: 'stage-start', stageId: 'develop' }),
      ev({ spanId: 's2e', type: 'stage-end', parentSpanId: 's2', stageId: 'develop', status: 'SUCCESS' }),
    ];
    expect(extractBhsInputs(events).toolRepetition).toBe(1);
  });

  it('toolHallucination：tool-call 状态 error/failed → 幻觉回退计数（大小写不敏感）', () => {
    const events = [
      ev({ spanId: 's1', type: 'stage-start', stageId: 'requirement' }),
      ev({ spanId: 'tc1', type: 'tool-call', parentSpanId: 's1', status: 'error' }),
      ev({ spanId: 'tc2', type: 'tool-call', parentSpanId: 's1', status: 'FAILED' }),
      ev({ spanId: 'tc3', type: 'tool-call', parentSpanId: 's1', status: 'ok' }),
    ];
    const inputs = extractBhsInputs(events);
    expect(inputs.toolHallucination).toBe(2);
  });

  it('stepEfficiency：实际步数超预估 → 超出部分；estimatedSteps 可配置', () => {
    // actualSteps = 2 stage-start + 3 tool-call = 5；预估默认 = 去重 stage 数 2 + 1 = 3 → 2
    const events = [
      ev({ spanId: 'a', type: 'stage-start', stageId: 'requirement' }),
      ev({ spanId: 'b', type: 'stage-start', stageId: 'architecture' }),
      ev({ spanId: 'c', type: 'tool-call', parentSpanId: 'a' }),
      ev({ spanId: 'd', type: 'tool-call', parentSpanId: 'a' }),
      ev({ spanId: 'e', type: 'tool-call', parentSpanId: 'b' }),
    ];
    expect(extractBhsInputs(events).stepEfficiency).toBe(2);
    expect(extractBhsInputs(events, { estimatedSteps: 5 }).stepEfficiency).toBe(0);
  });

  it('tokenAnomaly：token 超基线 → 每 tokensPerUnit 计 1 单位', () => {
    const events = [
      ev({ spanId: 'a', type: 'stage-start', stageId: 'requirement' }),
      ev({ spanId: 'b', type: 'tool-call', parentSpanId: 'a', metrics: { tokens: 1500 } }),
      ev({ spanId: 'c', type: 'tool-call', parentSpanId: 'a', metrics: { tokens: 900 } }),
    ];
    // total 2400；基线 500 → 超出 1900 → ceil(1900/1000)=2
    expect(extractBhsInputs(events, { tokenBaseline: 500 }).tokenAnomaly).toBe(2);
    // 基线高于 total → 0
    expect(extractBhsInputs(events, { tokenBaseline: 3000 }).tokenAnomaly).toBe(0);
    // 默认基线 0：ceil(2400/1000)=3
    expect(extractBhsInputs(events).tokenAnomaly).toBe(3);
  });
});

describe('computeBhsFromEvents（一步到位：总分 + 五独立分 + 输入）', () => {
  it('总分 + 五独立分 + 输入同出', () => {
    const events = [
      ev({ spanId: 's1', type: 'stage-start', stageId: 'requirement' }),
      ev({ spanId: 's1e', type: 'stage-end', parentSpanId: 's1', stageId: 'requirement', status: 'FAILED' }),
    ];
    const result = computeBhsFromEvents(events);
    // toolRepetition=1 → -20；actual=1, est=2 → stepEfficiency=0；score=80
    expect(result.inputs.toolRepetition).toBe(1);
    expect(result.dimensions.toolRepetition).toBe(99);
    expect(result.dimensions.planAdherence).toBe(100);
    expect(result.score).toBe(80);
  });

  it('权重可透传（可配置权重链路）', () => {
    const events = [
      ev({ spanId: 's1', type: 'stage-start', stageId: 'requirement' }),
      ev({ spanId: 's1e', type: 'stage-end', parentSpanId: 's1', stageId: 'requirement', status: 'FAILED' }),
    ];
    // toolRepetition 权重 50 → 100 - 50 = 50
    expect(computeBhsFromEvents(events, {}, { toolRepetition: 50 }).score).toBe(50);
  });
});
