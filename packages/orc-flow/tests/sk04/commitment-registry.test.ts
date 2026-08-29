/**
 * 承诺登记表单测：字段校验（R1 字段级）+ 默认 promise 映射 + 状态流转 + 双时点覆盖率（SK-04 §2.2/§5.3）。
 */
import { describe, expect, it } from 'vitest';
import {
  TIER_TO_PROMISE,
  TIER_TO_REQUIRES_IMPL,
  buildCommitmentRegistry,
  computeCoverage,
  createCommitment,
  defaultPromiseFor,
  defaultRequiresImpl,
  defaultStatusFor,
  isDraftPrePostTier,
  isFrontTier,
  isPostTier,
  isPrePromise,
  markGenerated,
  markReady,
  markReviewed,
  mergeCommitments,
  validateCommitment,
} from '../../src/sk04/commitment-registry.js';
import { classifyTier } from '../../src/sk04/tier-classifier.js';
import type { CommitmentEntry, Tier } from '../../src/sk04/types.js';
import { FIXED_NOW, scenario } from './helpers.js';

function validEntry(overrides: Partial<CommitmentEntry> = {}): CommitmentEntry {
  return {
    tier: 'e2e',
    promise: 'pre',
    requires_impl: false,
    contract_ref: 'REQ-001',
    mapped_req_ids: ['REQ-001'],
    status: 'draft',
    generated_at: FIXED_NOW,
    reviewed_at: null,
    ...overrides,
  };
}

describe('SK-04 承诺登记表：默认 promise / requires_impl / status 映射', () => {
  it('默认 promise 映射：e2e/api-contract→pre、integration→draft-pre-post、unit→post（§2.1）', () => {
    expect(defaultPromiseFor('e2e')).toBe('pre');
    expect(defaultPromiseFor('api-contract')).toBe('pre');
    expect(defaultPromiseFor('integration')).toBe('draft-pre-post');
    expect(defaultPromiseFor('unit')).toBe('post');
    expect(TIER_TO_PROMISE).toEqual({
      e2e: 'pre',
      'api-contract': 'pre',
      integration: 'draft-pre-post',
      unit: 'post',
    });
  });

  it('默认 requires_impl：E2E/API 不依赖实现，集成/单元依赖（§1.2）', () => {
    expect(defaultRequiresImpl('e2e')).toBe(false);
    expect(defaultRequiresImpl('api-contract')).toBe(false);
    expect(defaultRequiresImpl('integration')).toBe(true);
    expect(defaultRequiresImpl('unit')).toBe(true);
    expect(TIER_TO_REQUIRES_IMPL).toEqual({
      e2e: false,
      'api-contract': false,
      integration: true,
      unit: true,
    });
  });

  it('默认初始 status：前置档/集成 = draft，单元档 = pending-post（§2.2/§7.1）', () => {
    expect(defaultStatusFor('e2e')).toBe('draft');
    expect(defaultStatusFor('api-contract')).toBe('draft');
    expect(defaultStatusFor('integration')).toBe('draft');
    expect(defaultStatusFor('unit')).toBe('pending-post');
  });

  it('档位分类辅助：isFrontTier / isDraftPrePostTier / isPostTier / isPrePromise', () => {
    expect(isFrontTier('e2e')).toBe(true);
    expect(isFrontTier('api-contract')).toBe(true);
    expect(isFrontTier('integration')).toBe(false);
    expect(isFrontTier('unit')).toBe(false);
    expect(isDraftPrePostTier('integration')).toBe(true);
    expect(isPostTier('unit')).toBe(true);
    expect(isPrePromise('pre')).toBe(true);
    expect(isPrePromise('post')).toBe(false);
  });

  it('createCommitment 应用档位默认映射；显式覆写优先', () => {
    const entry = createCommitment({
      tier: 'unit',
      contractRef: 'REQ-002',
      mappedReqIds: ['REQ-002'],
      generatedAt: FIXED_NOW,
    });
    expect(entry.promise).toBe('post');
    expect(entry.requires_impl).toBe(true);
    expect(entry.status).toBe('pending-post');
    expect(entry.reviewed_at).toBeNull();

    const override = createCommitment({
      tier: 'unit',
      contractRef: 'REQ-002',
      mappedReqIds: ['REQ-002'],
      generatedAt: FIXED_NOW,
      promise: 'post',
      requiresImpl: true,
      status: 'draft',
    });
    expect(override.status).toBe('draft');
  });
});

describe('SK-04 承诺登记表：validateCommitment（R1 字段级）', () => {
  it('合法条目通过（含 reviewed 状态关联）', () => {
    expect(validateCommitment(validEntry()).valid).toBe(true);
    expect(
      validateCommitment(
        validEntry({ status: 'reviewed', reviewed_at: FIXED_NOW }),
      ).valid,
    ).toBe(true);
  });

  it('缺失/非法字段报错：枚举、contract_ref、mapped_req_ids、时间格式', () => {
    const result = validateCommitment(
      validEntry({
        tier: 'smoke' as Tier,
        promise: 'unknown' as CommitmentEntry['promise'],
        contract_ref: '',
        mapped_req_ids: [],
        status: 'approved' as CommitmentEntry['status'],
        generated_at: 'not-a-date',
        reviewed_at: 'also-not-a-date',
      }),
    );
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThanOrEqual(6);
    expect(result.errors.some((e) => e.includes('tier 非法'))).toBe(true);
    expect(result.errors.some((e) => e.includes('contract_ref 缺失'))).toBe(true);
    expect(result.errors.some((e) => e.includes('mapped_req_ids'))).toBe(true);
    expect(result.errors.some((e) => e.includes('generated_at 必须为 ISO8601'))).toBe(true);
  });

  it('reviewed 状态关联：ready 无 reviewed_at / draft 有 reviewed_at 均报错', () => {
    expect(validateCommitment(validEntry({ status: 'ready', reviewed_at: null })).valid).toBe(false);
    expect(validateCommitment(validEntry({ status: 'draft', reviewed_at: FIXED_NOW })).valid).toBe(false);
    expect(validateCommitment(validEntry({ status: 'pending-post', reviewed_at: FIXED_NOW })).valid).toBe(false);
  });

  it('strictPromiseMapping：promise 与档位默认映射不符报错', () => {
    expect(validateCommitment(validEntry({ promise: 'post' })).valid).toBe(true); // 默认不强制
    const strict = validateCommitment(validEntry({ promise: 'post' }), { strictPromiseMapping: true });
    expect(strict.valid).toBe(false);
    expect(strict.errors.some((e) => e.includes('promise 与档位默认映射不符'))).toBe(true);
  });
});

describe('SK-04 承诺登记表：登记表构建与状态流转', () => {
  it('buildCommitmentRegistry：混合档位全部登记，单元档 pending-post（§7.1 T1 附带动作）', () => {
    const scenarios = [
      scenario('S-E2E', ['REQ-001'], 'e2e'),
      scenario('S-API', ['REQ-002'], 'api-contract'),
      scenario('S-INT', ['REQ-003'], 'integration'),
      scenario('S-UNIT', ['REQ-004'], 'unit'),
    ];
    const classified = scenarios.map((s) => ({ scenario: s, verdict: classifyTier(s) }));
    const registry = buildCommitmentRegistry(classified, FIXED_NOW);
    expect(registry).toHaveLength(4);
    expect(registry.map((e) => e.promise)).toEqual(['pre', 'pre', 'draft-pre-post', 'post']);
    expect(registry.map((e) => e.status)).toEqual(['draft', 'draft', 'draft', 'pending-post']);
    expect(registry[3]?.mapped_req_ids).toEqual(['REQ-004']);
  });

  it('markGenerated：pending-post → draft 且刷新 generated_at；draft 保持 draft', () => {
    const unit = validEntry({ tier: 'unit', promise: 'post', status: 'pending-post' });
    const generated = markGenerated(unit, '2026-08-29T00:00:00.000Z');
    expect(generated.status).toBe('draft');
    expect(generated.generated_at).toBe('2026-08-29T00:00:00.000Z');

    const front = validEntry({ status: 'draft' });
    expect(markGenerated(front, '2026-08-29T00:00:00.000Z').status).toBe('draft');
  });

  it('markReviewed / markReady：写回 reviewed_at，review 后校验通过', () => {
    const reviewed = markReviewed(validEntry(), '2026-08-28T01:00:00.000Z');
    expect(reviewed.status).toBe('reviewed');
    expect(reviewed.reviewed_at).toBe('2026-08-28T01:00:00.000Z');
    expect(validateCommitment(reviewed).valid).toBe(true);

    const ready = markReady(validEntry(), '2026-08-28T01:00:00.000Z');
    expect(ready.status).toBe('ready');
    expect(validateCommitment(ready).valid).toBe(true);
  });

  it('mergeCommitments（T2）：unit pending-post → draft，前置档 reviewed/ready 保留', () => {
    const scenarios = [
      scenario('S-E2E', ['REQ-001'], 'e2e'),
      scenario('S-UNIT', ['REQ-004'], 'unit'),
    ];
    const classified = scenarios.map((s) => ({ scenario: s, verdict: classifyTier(s) }));
    const v1 = buildCommitmentRegistry(classified, FIXED_NOW);
    const v1Reviewed = v1.map((e, i) => (i === 0 ? markReady(e, '2026-08-28T01:00:00.000Z') : e));

    const merged = mergeCommitments(v1Reviewed, classified, '2026-08-29T00:00:00.000Z');
    expect(merged[0]?.status).toBe('ready'); // 前置档 review 状态保留
    expect(merged[0]?.reviewed_at).toBe('2026-08-28T01:00:00.000Z');
    expect(merged[1]?.status).toBe('draft'); // unit pending-post → draft
    expect(merged[1]?.generated_at).toBe('2026-08-29T00:00:00.000Z');
  });
});

describe('SK-04 承诺登记表：双时点覆盖率（§5.2/§5.3）', () => {
  const frozenACs = ['REQ-001', 'REQ-002', 'REQ-003', 'REQ-004'];

  it('前置档口径（scope=front）：只计 E2E/API/集成，单元档不计入', () => {
    const registry = buildCommitmentRegistry(
      [
        scenario('S-E2E', ['REQ-001'], 'e2e'),
        scenario('S-API', ['REQ-002'], 'api-contract'),
        scenario('S-INT', ['REQ-003'], 'integration'),
        scenario('S-UNIT', ['REQ-004'], 'unit'),
      ].map((s) => ({ scenario: s, verdict: classifyTier(s) })),
      FIXED_NOW,
    );
    const report = computeCoverage(registry, frozenACs, { scope: 'front', gate: 0.8 });
    expect(report.scope).toBe('front');
    expect(report.coveredACs).toEqual(['REQ-001', 'REQ-002', 'REQ-003']);
    expect(report.rate).toBeCloseTo(0.75);
    expect(report.meetsGate).toBe(false); // 0.75 < 0.8
  });

  it('总口径（scope=total）：T1 时单元档 pending-post 被排除 → cov_total 未满（§5.3 常态）', () => {
    const registry = buildCommitmentRegistry(
      [
        scenario('S-E2E', ['REQ-001'], 'e2e'),
        scenario('S-UNIT', ['REQ-004'], 'unit'),
      ].map((s) => ({ scenario: s, verdict: classifyTier(s) })),
      FIXED_NOW,
    );
    const report = computeCoverage(registry, frozenACs, { scope: 'total' });
    expect(report.rate).toBeCloseTo(0.25); // 仅 REQ-001（unit 为 pending-post 不计）
    expect(report.meetsGate).toBe(false);
  });

  it('T2 单元档生成（markGenerated → draft）后计入总覆盖率（汇合点兜底，§5.3）', () => {
    const classified = [
      scenario('S-E2E', ['REQ-001'], 'e2e'),
      scenario('S-UNIT', ['REQ-004'], 'unit'),
    ].map((s) => ({ scenario: s, verdict: classifyTier(s) }));
    const merged = mergeCommitments(
      buildCommitmentRegistry(classified, FIXED_NOW),
      classified,
      '2026-08-29T00:00:00.000Z',
    );
    const report = computeCoverage(merged, frozenACs, { scope: 'total' });
    expect(report.coveredACs).toEqual(['REQ-001', 'REQ-004']);
    expect(report.rate).toBeCloseTo(0.5);
  });

  it('reviewedOnly：仅统计已 review 通过的映射（§5.2 分子口径）', () => {
    const classified = [
      scenario('S-E2E', ['REQ-001'], 'e2e'),
      scenario('S-API', ['REQ-002'], 'api-contract'),
    ].map((s) => ({ scenario: s, verdict: classifyTier(s) }));
    const registry = buildCommitmentRegistry(classified, FIXED_NOW);
    const withReview = registry.map((e, i) => (i === 0 ? markReviewed(e, FIXED_NOW) : e));
    const report = computeCoverage(withReview, ['REQ-001', 'REQ-002'], { scope: 'front', reviewedOnly: true });
    expect(report.coveredACs).toEqual(['REQ-001']); // 仅已 review 的条目
    expect(report.rate).toBeCloseTo(0.5);
  });
});
