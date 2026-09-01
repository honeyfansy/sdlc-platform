/**
 * L1 检查规则单测（SK-04 §7.3 职责 4）：R1 schema 校验 / R2 前置档 develop 前登记 / R3 前置档覆盖率 /
 * R4 T1 禁止单元档 / R5 单元断言符号存在性。
 */
import { describe, expect, it } from 'vitest';
import {
  checkR1,
  checkR2,
  checkR3,
  checkR4,
  checkR5,
  runL1Checks,
} from '../../src/sk04/l1-checks.js';
import { buildCommitmentRegistry, markReady } from '../../src/sk04/commitment-registry.js';
import { classifyTier } from '../../src/sk04/tier-classifier.js';
import type { CommitmentEntry } from '../../src/sk04/types.js';
import { FIXED_NOW, scenario } from './helpers.js';

const DEV_DONE = '2026-08-28T12:00:00.000Z'; // develop 完成时点

function entry(overrides: Partial<CommitmentEntry> = {}): CommitmentEntry {
  return {
    tier: 'e2e',
    promise: 'pre',
    requires_impl: false,
    contract_ref: 'REQ-001',
    mapped_req_ids: ['REQ-001'],
    status: 'ready',
    generated_at: '2026-08-28T00:00:00.000Z', // develop 完成前登记
    reviewed_at: FIXED_NOW,
    ...overrides,
  };
}

/** 4 档混合登记表（前置档 ready，单元档 pending-post）。 */
function mixedRegistry(): CommitmentEntry[] {
  return buildCommitmentRegistry(
    [
      scenario('S-E2E', ['REQ-001'], 'e2e'),
      scenario('S-API', ['REQ-002'], 'api-contract'),
      scenario('S-INT', ['REQ-003'], 'integration'),
      scenario('S-UNIT', ['REQ-004'], 'unit'),
    ].map((s) => ({ scenario: s, verdict: classifyTier(s) })),
    FIXED_NOW,
  ).map((e) => (e.promise === 'pre' ? markReady(e, FIXED_NOW) : e));
}

describe('R1：承诺登记表 schema 校验', () => {
  it('全部条目合法 → pass', () => {
    const result = checkR1(mixedRegistry());
    expect(result.pass).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it('任一条目字段不合法 → fail 并列出违规（contract_ref 定位）', () => {
    const bad = entry({ tier: 'unit', promise: 'post', status: 'pending-post', generated_at: 'n/a' });
    const result = checkR1([entry(), bad]);
    expect(result.pass).toBe(false);
    expect(result.violations.some((v) => v.includes('contract_ref=REQ-001'))).toBe(true);
    expect(result.violations.some((v) => v.includes('generated_at 必须为 ISO8601'))).toBe(true);
  });
});

describe('R2：前置档在 develop 完成前已登记', () => {
  it('前置档 ready 且登记早于 develop 完成 → pass', () => {
    const result = checkR2(mixedRegistry(), DEV_DONE);
    expect(result.pass).toBe(true);
  });

  it('前置档登记晚于 develop 完成 → fail（时间戳对比，§3.1）', () => {
    const late = entry({ generated_at: '2026-08-28T13:00:00.000Z' }); // develop 完成后才登记
    const result = checkR2([late], DEV_DONE);
    expect(result.pass).toBe(false);
    expect(result.violations.some((v) => v.includes('登记晚于 dev 完成'))).toBe(true);
  });

  it('前置档未登记为 ready（status=draft）→ fail（§2.2 promise=pre 语义）', () => {
    const draft = entry({ status: 'draft', reviewed_at: null });
    const result = checkR2([draft], DEV_DONE);
    expect(result.pass).toBe(false);
    expect(result.violations.some((v) => v.includes('未在 dev 完成前登记为 ready'))).toBe(true);
  });

  it('期望的前置档场景未登记 → fail（登记完整性）', () => {
    const result = checkR2([entry()], DEV_DONE, { expectedPreScenarioIds: ['REQ-001', 'REQ-002'] });
    expect(result.pass).toBe(false);
    expect(result.violations.some((v) => v.includes('前置档场景未登记: REQ-002'))).toBe(true);
  });

  it('单元档（promise=post / pending-post）不参与 R2（§2.2：不算未兑现）', () => {
    const unit = entry({ tier: 'unit', promise: 'post', status: 'pending-post', reviewed_at: null });
    const result = checkR2([unit], DEV_DONE);
    expect(result.pass).toBe(true);
  });
});

describe('R3：前置档覆盖率门禁（§5.3 T1 判定，门禁线 0.8）', () => {
  it('cov_front ≥ 门禁线 → pass（3/3 前置档 AC 全映射 = 100%）', () => {
    const result = checkR3(mixedRegistry(), ['REQ-001', 'REQ-002', 'REQ-003']);
    expect(result.pass).toBe(true);
  });

  it('cov_front < 门禁线 → fail（阻断打回）', () => {
    // 只有 1 个前置档 AC 被映射：cov_front = 1/4 = 0.25 < 0.8
    const partial = [entry({ contract_ref: 'REQ-001', mapped_req_ids: ['REQ-001'] })];
    const result = checkR3(partial, ['REQ-001', 'REQ-002', 'REQ-003', 'REQ-004']);
    expect(result.pass).toBe(false);
    expect(result.violations.some((v) => v.includes('前置档覆盖率'))).toBe(true);
    expect(result.violations.some((v) => v.includes('25.0%'))).toBe(true);
  });
});

describe('R4：T1 阶段禁止产出单元档用例（§4.4 规则 2）', () => {
  it('T1 用例集无单元档 → pass', () => {
    const result = checkR4([
      { caseId: 'sk04:v1:S-E2E', tier: 'e2e' },
      { caseId: 'sk04:v1:S-API', tier: 'api-contract' },
      { caseId: 'sk04:v1:S-INT', tier: 'integration' },
    ]);
    expect(result.pass).toBe(true);
  });

  it('T1 出现单元档用例 → fail 并列出 caseId（产出即视为幻觉）', () => {
    const result = checkR4([
      { caseId: 'sk04:v1:S-E2E', tier: 'e2e' },
      { caseId: 'sk04:v1:S-UNIT', tier: 'unit' },
    ]);
    expect(result.pass).toBe(false);
    expect(result.violations.some((v) => v.includes('sk04:v1:S-UNIT'))).toBe(true);
  });
});

describe('R5：T2 单元用例断言符号存在于 develop 产物（§4.4 规则 1）', () => {
  it('单元用例全部符号命中 develop 符号表 → pass', () => {
    const result = checkR5(
      [{ caseId: 'sk04:v2:S-UNIT', tier: 'unit', symbolRefs: ['computeTotal', 'applyDiscount'] }],
      ['computeTotal', 'applyDiscount', 'validateOrder'],
    );
    expect(result.pass).toBe(true);
  });

  it('单元用例引用不存在符号 → fail 并列出缺失符号', () => {
    const result = checkR5(
      [{ caseId: 'sk04:v2:S-UNIT', tier: 'unit', symbolRefs: ['computeTotal', 'ghostFn'] }],
      ['computeTotal'],
    );
    expect(result.pass).toBe(false);
    expect(result.violations.some((v) => v.includes('sk04:v2:S-UNIT'))).toBe(true);
    expect(result.violations.some((v) => v.includes('ghostFn'))).toBe(true);
  });

  it('非单元档用例不参与符号检查', () => {
    const result = checkR5(
      [{ caseId: 'sk04:v2:S-INT', tier: 'integration', symbolRefs: ['ghostFn'] }],
      [],
    );
    expect(result.pass).toBe(true);
  });
});

describe('runL1Checks：汇总执行 R1~R5 子集', () => {
  it('按输入可用性执行对应规则', () => {
    const registry = mixedRegistry();
    const results = runL1Checks({
      commitments: registry,
      devCompletedAt: DEV_DONE,
      frozenACs: ['REQ-001', 'REQ-002', 'REQ-003'], // 前置档 3/3 = 100% ≥ 门禁线
      t1Cases: [
        { caseId: 'sk04:v1:S-E2E', tier: 'e2e' },
        { caseId: 'sk04:v1:S-API', tier: 'api-contract' },
        { caseId: 'sk04:v1:S-INT', tier: 'integration' },
      ],
      t2Cases: [
        { caseId: 'sk04:v2:S-UNIT', tier: 'unit', symbolRefs: ['computeTotal'] },
        { caseId: 'sk04:v2:S-INT', tier: 'integration', symbolRefs: [] },
      ],
      devSymbols: ['computeTotal'],
      expectedPreScenarioIds: ['REQ-001', 'REQ-002'],
    });
    expect(results.map((r) => r.rule)).toEqual(['R1', 'R2', 'R3', 'R4', 'R5']);
    expect(results.every((r) => r.pass)).toBe(true);
  });

  it('未提供时点输入则不执行对应规则（只跑 R1）', () => {
    const results = runL1Checks({ commitments: [entry()] });
    expect(results.map((r) => r.rule)).toEqual(['R1']);
  });
});
