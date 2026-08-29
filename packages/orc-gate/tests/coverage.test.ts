/**
 * B1 覆盖率门禁：computeCoverage 纯函数测试（分子/分母/分组/未覆盖清单）+ 形状守卫。
 */

import { describe, expect, it } from 'vitest';
import { computeCoverage, isAcBaseline, isAcMapping, MAX_ACS_PER_TEST_CASE } from '../src/index.js';
import { makeAcItem, makeBaseline, makeMapping } from './coverage-fixtures.js';

describe('computeCoverage — 分母（冻结 AC 总数）', () => {
  it('testable=true 计入分母，testable=false 不计分母', () => {
    const baseline = makeBaseline([
      makeAcItem({ id: 'AC-001' }),
      makeAcItem({ id: 'AC-002', testable: false }),
      makeAcItem({ id: 'AC-003', testable: false, tag: 'manual' }),
    ]);
    const r = computeCoverage(baseline, makeMapping([{ testCaseId: 'TC-1', acIds: ['AC-001'], reviewed: true }]));
    expect(r.covTotal).toBe(1);
    expect(r.covFront).toBe(1);
    expect(r.byRequirement['REQ-001']).toEqual({ num: 1, den: 1 });
  });

  it('不可测 AC 不出现在未覆盖清单', () => {
    const baseline = makeBaseline([makeAcItem({ id: 'AC-001', testable: false })]);
    const r = computeCoverage(baseline, makeMapping([]));
    expect(r.covTotal).toBe(0);
    expect(r.covFront).toBe(0);
    expect(r.uncovered).toEqual([]);
  });

  it('空基线（无可测 AC）→ covTotal=0 / byRequirement 空', () => {
    const r = computeCoverage(makeBaseline([]), makeMapping([]));
    expect(r.covTotal).toBe(0);
    expect(r.covFront).toBe(0);
    expect(r.uncovered).toEqual([]);
    expect(r.byRequirement).toEqual({});
  });
});

describe('computeCoverage — 分子（已 review 用例映射）', () => {
  it('reviewed=true 的映射计入分子', () => {
    const baseline = makeBaseline([makeAcItem({ id: 'AC-001' })]);
    const r = computeCoverage(baseline, makeMapping([{ testCaseId: 'TC-1', acIds: ['AC-001'], reviewed: true }]));
    expect(r.covFront).toBe(1);
  });

  it('reviewed=false 的映射不计入分子（AC 留在未覆盖清单）', () => {
    const baseline = makeBaseline([makeAcItem({ id: 'AC-001' })]);
    const r = computeCoverage(baseline, makeMapping([{ testCaseId: 'TC-1', acIds: ['AC-001'], reviewed: false }]));
    expect(r.covFront).toBe(0);
    expect(r.uncovered).toEqual(['[REQ-001] AC-001: 系统能正确登录']);
  });

  it('多条已 review 用例映射同一 AC 只计一次（去重）', () => {
    const baseline = makeBaseline([makeAcItem({ id: 'AC-001' })]);
    const r = computeCoverage(baseline, makeMapping([
      { testCaseId: 'TC-1', acIds: ['AC-001'], reviewed: true },
      { testCaseId: 'TC-2', acIds: ['AC-001'], reviewed: true },
    ]));
    expect(r.covFront).toBe(1);
  });

  it('映射指向基线外 AC → 忽略（引用完整性归 L1）', () => {
    const baseline = makeBaseline([makeAcItem({ id: 'AC-001' })]);
    const r = computeCoverage(baseline, makeMapping([{ testCaseId: 'TC-1', acIds: ['AC-999'], reviewed: true }]));
    expect(r.covFront).toBe(0);
    expect(r.uncovered).toEqual(['[REQ-001] AC-001: 系统能正确登录']);
  });
});

describe('computeCoverage — 单用例映射 AC 上限 ≤3（防万能用例）', () => {
  it(`恰好 ${MAX_ACS_PER_TEST_CASE} 个 AC → 全部计入分子`, () => {
    const baseline = makeBaseline([
      makeAcItem({ id: 'AC-001' }),
      makeAcItem({ id: 'AC-002' }),
      makeAcItem({ id: 'AC-003' }),
    ]);
    const r = computeCoverage(baseline, makeMapping([
      { testCaseId: 'TC-1', acIds: ['AC-001', 'AC-002', 'AC-003'], reviewed: true },
    ]));
    expect(r.covFront).toBe(3);
    expect(r.uncovered).toEqual([]);
  });

  it(`超过 ${MAX_ACS_PER_TEST_CASE} 个 AC → 该用例映射整体不计分子（AC 留在未覆盖清单）`, () => {
    const baseline = makeBaseline([
      makeAcItem({ id: 'AC-001' }),
      makeAcItem({ id: 'AC-002' }),
      makeAcItem({ id: 'AC-003' }),
      makeAcItem({ id: 'AC-004' }),
    ]);
    const r = computeCoverage(baseline, makeMapping([
      { testCaseId: 'TC-1', acIds: ['AC-001', 'AC-002', 'AC-003', 'AC-004'], reviewed: true },
    ]));
    expect(r.covFront).toBe(0);
    expect(r.uncovered).toHaveLength(4);
  });
});

describe('computeCoverage — 按需求分组 + 未覆盖清单', () => {
  it('byRequirement 按需求统计 num/den', () => {
    const baseline = makeBaseline([
      makeAcItem({ id: 'AC-001' }),
      makeAcItem({ id: 'AC-002' }),
      makeAcItem({ id: 'AC-003', requirementId: 'REQ-002' }),
    ]);
    const r = computeCoverage(baseline, makeMapping([{ testCaseId: 'TC-1', acIds: ['AC-001'], reviewed: true }]));
    expect(r.byRequirement['REQ-001']).toEqual({ num: 1, den: 2 });
    expect(r.byRequirement['REQ-002']).toEqual({ num: 0, den: 1 });
  });

  it('未覆盖清单按需求分组（需求 id 排序，组内保持基线顺序）', () => {
    const baseline = makeBaseline([
      makeAcItem({ id: 'AC-001', requirementId: 'REQ-B' }),
      makeAcItem({ id: 'AC-002', requirementId: 'REQ-A' }),
      makeAcItem({ id: 'AC-003', requirementId: 'REQ-A', text: '第二个未覆盖' }),
    ]);
    const r = computeCoverage(baseline, makeMapping([{ testCaseId: 'TC-1', acIds: ['AC-002'], reviewed: true }]));
    expect(r.uncovered).toEqual([
      '[REQ-A] AC-003: 第二个未覆盖',
      '[REQ-B] AC-001: 系统能正确登录',
    ]);
  });

  it('全覆盖 → covFront=covTotal / uncovered 空', () => {
    const baseline = makeBaseline([makeAcItem({ id: 'AC-001' }), makeAcItem({ id: 'AC-002' })]);
    const r = computeCoverage(baseline, makeMapping([
      { testCaseId: 'TC-1', acIds: ['AC-001'], reviewed: true },
      { testCaseId: 'TC-2', acIds: ['AC-002'], reviewed: true },
    ]));
    expect(r.covFront).toBe(2);
    expect(r.covTotal).toBe(2);
    expect(r.uncovered).toEqual([]);
  });
});

describe('形状守卫 isAcBaseline / isAcMapping', () => {
  it('isAcBaseline：合法快照 true；frozen 非 true / 缺字段 / 坏 acs → false', () => {
    expect(isAcBaseline(makeBaseline([makeAcItem()]))).toBe(true);
    expect(isAcBaseline({ version: 'v1', frozen: false, checksum: 'x', acs: [] })).toBe(false);
    expect(isAcBaseline({ version: 'v1', frozen: true, checksum: 'x' })).toBe(false);
    expect(isAcBaseline({ version: '', frozen: true, checksum: 'x', acs: [] })).toBe(false);
    expect(isAcBaseline({ version: 'v1', frozen: true, checksum: 'x', acs: [{ id: 1 }] })).toBe(false);
    expect(isAcBaseline(null)).toBe(false);
    expect(isAcBaseline('baseline')).toBe(false);
  });

  it('isAcMapping：合法映射 true；坏条目 / 非对象 → false', () => {
    expect(isAcMapping(makeMapping([{ testCaseId: 'T1', acIds: ['AC-001'], reviewed: true }]))).toBe(true);
    expect(isAcMapping({ mappings: [{ testCaseId: 'T1', acIds: 'AC-001', reviewed: true }] })).toBe(false);
    expect(isAcMapping({ mappings: [{ testCaseId: 'T1', acIds: ['AC-001'], reviewed: 'yes' }] })).toBe(false);
    expect(isAcMapping({ mappings: 'x' })).toBe(false);
    expect(isAcMapping({})).toBe(false);
    expect(isAcMapping(42)).toBe(false);
  });
});
