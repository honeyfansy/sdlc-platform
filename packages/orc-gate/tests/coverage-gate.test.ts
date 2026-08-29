/**
 * B1 覆盖率门禁：evaluateCoverageGate 门禁判定测试
 * （report-only flag vs block / 单需求下限 / 自定义阈值 / 边界）。
 */

import { describe, expect, it } from 'vitest';
import {
  evaluateCoverageGate,
  DEFAULT_GATE_LINE,
  DEFAULT_PER_REQUIREMENT_FLOOR,
} from '../src/index.js';
import type { CoverageGateInput } from '../src/index.js';

/** 默认输入：1/2 = 50% 覆盖，REQ-001 也低于单需求下限 */
function input(over: Partial<CoverageGateInput> = {}): CoverageGateInput {
  return {
    acVersion: 'ac-v1',
    covFront: 1,
    covTotal: 2,
    byRequirement: { 'REQ-001': { num: 1, den: 2 } },
    uncovered: ['[REQ-001] AC-002: 未覆盖'],
    ...over,
  };
}

describe('evaluateCoverageGate — 达标 / 未达标', () => {
  it('100% 达标 → decision=pass / decidedBy=l2 / violations 空', () => {
    const r = evaluateCoverageGate(input({
      covFront: 2,
      covTotal: 2,
      byRequirement: { 'REQ-001': { num: 2, den: 2 } },
      uncovered: [],
    }));
    expect(r.decision).toBe('pass');
    expect(r.decidedBy).toBe('l2');
    expect(r.gateViolations).toEqual([]);
    expect(r.coverage.percentage).toBe(100);
  });

  it('低于门禁线（50% < 80%）→ report-only flag，violations 含门禁线说明；未覆盖清单随结果输出', () => {
    const r = evaluateCoverageGate(input());
    expect(r.decision).toBe('flag');
    expect(r.gateViolations[0]).toContain('低于门禁线 80%');
    expect(r.gateViolations.join(';')).toContain('低于单需求下限 60%');
    // 未覆盖 AC 清单：L2 规则层在未达标时写入 l2.violations（见 l2-coverage.test.ts），此处随结果携带
    expect(r.uncovered).toEqual(['[REQ-001] AC-002: 未覆盖']);
  });

  it('blockMode=true（V2）→ 未达标 block，decidedBy 仍为 l2', () => {
    const r = evaluateCoverageGate(input(), { blockMode: true });
    expect(r.decision).toBe('block');
    expect(r.decidedBy).toBe('l2');
  });

  it('恰好等于门禁线（80%）→ pass（边界 >=）', () => {
    const r = evaluateCoverageGate(input({
      covFront: 8,
      covTotal: 10,
      byRequirement: { 'REQ-001': { num: 8, den: 10 } },
    }));
    expect(r.decision).toBe('pass');
  });

  it('covTotal=0（无可测 AC）→ 空分母按 100% 达标', () => {
    const r = evaluateCoverageGate(input({ covFront: 0, covTotal: 0, byRequirement: {}, uncovered: [] }));
    expect(r.decision).toBe('pass');
    expect(r.coverage.percentage).toBe(100);
  });
});

describe('evaluateCoverageGate — 单需求下限（防平均稀释）', () => {
  it('总量达标（80%）但某需求低于下限（50%）→ flag + 单需求下限违规', () => {
    const r = evaluateCoverageGate(input({
      covFront: 15,
      covTotal: 20,
      byRequirement: {
        'REQ-001': { num: 5, den: 10 }, // 50% < 60%
        'REQ-002': { num: 10, den: 10 }, // 100%
      },
    }));
    expect(r.decision).toBe('flag');
    expect(r.gateViolations.join(';')).toContain("需求 'REQ-001'");
    expect(r.gateViolations.join(';')).toContain('低于单需求下限 60%');
    expect(r.coverage.belowFloorRequirements).toEqual(['REQ-001']);
    expect(r.coverage.percentage).toBe(75);
  });

  it('恰好等于单需求下限（60%）→ pass（边界 >=）', () => {
    const r = evaluateCoverageGate(input({
      covFront: 10,
      covTotal: 10,
      byRequirement: {
        'REQ-001': { num: 3, den: 5 }, // 60% = 下限
        'REQ-002': { num: 5, den: 5 }, // 100%
      },
    }));
    expect(r.decision).toBe('pass');
    expect(r.coverage.belowFloorRequirements).toEqual([]);
  });
});

describe('evaluateCoverageGate — 自定义阈值 + 汇总输出', () => {
  it('自定义 gateLine=95 → 90% 覆盖 flag（默认 80 会 pass）', () => {
    const r = evaluateCoverageGate(input({
      covFront: 9,
      covTotal: 10,
      byRequirement: { 'REQ-001': { num: 9, den: 10 } },
    }), { gateLine: 95 });
    expect(r.decision).toBe('flag');
    expect(r.gateViolations[0]).toContain('低于门禁线 95%');
  });

  it('自定义 floor=70 → 需求 65% 覆盖 flag（默认 60 会 pass）', () => {
    const r = evaluateCoverageGate(input({
      covFront: 16,
      covTotal: 20,
      byRequirement: {
        'REQ-001': { num: 13, den: 20 }, // 65% < 70%（默认 60 下不违规）
      },
    }), { perRequirementFloor: 70 });
    expect(r.decision).toBe('flag');
    expect(r.gateViolations.join(';')).toContain('低于单需求下限 70%');
    expect(r.coverage.belowFloorRequirements).toEqual(['REQ-001']);
  });

  it('默认阈值常量：门禁线 80 / 单需求下限 60', () => {
    expect(DEFAULT_GATE_LINE).toBe(80);
    expect(DEFAULT_PER_REQUIREMENT_FLOOR).toBe(60);
  });

  it('coverage 汇总完整输出（acVersion/分子分母/百分比/阈值/未覆盖清单）', () => {
    const r = evaluateCoverageGate(input());
    expect(r.coverage).toEqual({
      acVersion: 'ac-v1',
      covFront: 1,
      covTotal: 2,
      percentage: 50,
      gateLine: 80,
      perRequirementFloor: 60,
      belowFloorRequirements: ['REQ-001'],
      uncovered: ['[REQ-001] AC-002: 未覆盖'],
    });
  });
});
