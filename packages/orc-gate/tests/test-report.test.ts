/**
 * 缺口⑪/⑫：测试结果全通过校验 + 阶段级放行开关 + TestResultReport 结构化校验。
 *
 * 覆盖：
 * - checkTestPassGate 纯函数（缺口⑪）：全通过放行、failed>0 且无放行 block、
 *   failed>0 且放行 flag（allowNonFullPass=true）、覆盖率不足（默认 block / flag-coverage flag）、
 *   门槛可配、布尔/选项对象两种调用形态
 * - validateTestResultReport 纯函数（缺口⑫）：total>=0、passed+failed<=total、coverage/passRate
 *   0-100、cases status 合法、非对象输入
 * - runL2 规则接入：test-result-report（全通过 pass / failed>0 block / allowNonFullPass flag /
 *   覆盖率不足 / flag-coverage / 结构非法 block / 缺输入违规 / 门槛参数 / 阻断优先级）
 */

import { describe, expect, it } from 'vitest';
import { checkTestPassGate, runL2, validateTestResultReport } from '../src/index.js';
import { makeArtifact } from './memory.js';

/** 合法 TestResultReport（契约冻结字段：total/passed/failed/coverage/passRate/cases） */
const VALID_REPORT = {
  total: 10,
  passed: 10,
  failed: 0,
  coverage: 85,
  passRate: 100,
  cases: [
    { name: 'TC-01', status: 'passed' },
    { name: 'TC-02', status: 'passed' },
    { name: 'TC-03', status: 'passed' },
  ],
};

describe('checkTestPassGate — 测试结果全通过校验（缺口⑪ 纯函数）', () => {
  it('全通过（failed=0）+ 覆盖率达标 → 放行，无违规', () => {
    const r = checkTestPassGate(VALID_REPORT);
    expect(r.passed).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it('failed=0 但覆盖率恰好等于门槛 → 放行（边界 ≥）', () => {
    const r = checkTestPassGate({ ...VALID_REPORT, coverage: 80 });
    expect(r.passed).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it('failed>0 且未开放行开关 → 违规「测试未全通过（failed=N），需全通过或开阶段级放行」（block）', () => {
    const r = checkTestPassGate({ ...VALID_REPORT, total: 10, passed: 9, failed: 1, passRate: 90 });
    expect(r.passed).toBe(false);
    expect(r.violations).toHaveLength(1);
    expect(r.violations[0].code).toBe('not-full-pass');
    expect(r.violations[0].severity).toBe('block');
    expect(r.violations[0].message).toContain('测试未全通过（failed=1）');
    expect(r.violations[0].message).toContain('需全通过或开阶段级放行');
  });

  it('failed>0 但开阶段级放行（allowNonFullPass=true）→ 仅 flag（放行）', () => {
    const r = checkTestPassGate({ ...VALID_REPORT, total: 10, passed: 9, failed: 1, passRate: 90 }, true);
    expect(r.passed).toBe(true); // flag 不阻断 → 放行
    expect(r.violations).toHaveLength(1);
    expect(r.violations[0].code).toBe('not-full-pass');
    expect(r.violations[0].severity).toBe('flag');
    expect(r.violations[0].message).toContain('阶段级放行开关已开启');
  });

  it('allowNonFullPass 支持选项对象形态（与布尔等价）', () => {
    const r = checkTestPassGate(
      { ...VALID_REPORT, total: 10, passed: 8, failed: 2, passRate: 80 },
      { allowNonFullPass: true },
    );
    expect(r.passed).toBe(true);
    expect(r.violations[0].severity).toBe('flag');
  });

  it('覆盖率低于门槛（默认 80）→ 违规（block）', () => {
    const r = checkTestPassGate({ ...VALID_REPORT, coverage: 79 });
    expect(r.passed).toBe(false);
    expect(r.violations).toHaveLength(1);
    expect(r.violations[0].code).toBe('coverage-below-line');
    expect(r.violations[0].severity).toBe('block');
    expect(r.violations[0].message).toContain('测试覆盖率 79% 低于门槛 80%');
  });

  it('覆盖率不足 + coverageBlock=false → 仅 flag（放行）', () => {
    const r = checkTestPassGate({ ...VALID_REPORT, coverage: 50 }, { coverageBlock: false });
    expect(r.passed).toBe(true);
    expect(r.violations[0].code).toBe('coverage-below-line');
    expect(r.violations[0].severity).toBe('flag');
  });

  it('覆盖率门槛可配（coverageGateLine）', () => {
    const r = checkTestPassGate({ ...VALID_REPORT, coverage: 75 }, { coverageGateLine: 70 });
    expect(r.passed).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it('非对象/缺数值字段 → 防御性跳过 pass gate（结构违规归 validateTestResultReport）', () => {
    expect(checkTestPassGate(null).passed).toBe(true);
    expect(checkTestPassGate({}).passed).toBe(true);
  });
});

describe('validateTestResultReport — TestResultReport 结构化校验（缺口⑫ 纯函数）', () => {
  it('合法报告 → 无违规', () => {
    expect(validateTestResultReport(VALID_REPORT)).toEqual([]);
    expect(
      validateTestResultReport({ total: 0, passed: 0, failed: 0, coverage: 0, passRate: 0, cases: [] }),
    ).toEqual([]);
  });

  it('total/passed/failed 为负或非数值 → 逐字段违规', () => {
    for (const bad of [{ ...VALID_REPORT, total: -1 }, { ...VALID_REPORT, total: '10' }, { ...VALID_REPORT, passed: -1 }, { ...VALID_REPORT, failed: 'x' }]) {
      const vs = validateTestResultReport(bad);
      expect(vs.length).toBeGreaterThan(0);
    }
    expect(validateTestResultReport({ ...VALID_REPORT, total: -1 }).some((v) => v.path === '/total')).toBe(true);
    expect(validateTestResultReport({ ...VALID_REPORT, passed: -1 }).some((v) => v.path === '/passed')).toBe(true);
    expect(validateTestResultReport({ ...VALID_REPORT, failed: -1 }).some((v) => v.path === '/failed')).toBe(true);
  });

  it('passed+failed > total → 交叉约束违规', () => {
    const vs = validateTestResultReport({ ...VALID_REPORT, total: 10, passed: 9, failed: 2, passRate: 82 });
    expect(vs.some((v) => v.path === '/' && v.message.includes('passed+failed'))).toBe(true);
  });

  it('coverage/passRate 越界（<0 或 >100）→ 违规', () => {
    for (const bad of [
      { ...VALID_REPORT, coverage: -1 },
      { ...VALID_REPORT, coverage: 101 },
      { ...VALID_REPORT, passRate: -1 },
      { ...VALID_REPORT, passRate: 100.5 },
    ]) {
      const vs = validateTestResultReport(bad);
      expect(vs.length).toBeGreaterThan(0);
    }
    expect(validateTestResultReport({ ...VALID_REPORT, coverage: 101 }).some((v) => v.path === '/coverage')).toBe(true);
    expect(validateTestResultReport({ ...VALID_REPORT, passRate: -1 }).some((v) => v.path === '/passRate')).toBe(true);
  });

  it('cases 非数组 → 违规 /cases', () => {
    const vs = validateTestResultReport({ ...VALID_REPORT, cases: 'oops' });
    expect(vs.some((v) => v.path === '/cases')).toBe(true);
  });

  it('cases 项 status 非法（非 passed/failed/skipped）→ 违规 /cases[i].status', () => {
    const vs = validateTestResultReport({
      ...VALID_REPORT,
      cases: [
        { name: 'TC-01', status: 'passed' },
        { name: 'TC-02', status: 'flaky' },
      ],
    });
    expect(vs.some((v) => v.path === '/cases[1].status' && v.message.includes("'flaky' 非法"))).toBe(true);
  });

  it('cases 项缺 name → 违规 /cases[i].name；项非对象 → 违规 /cases[i]', () => {
    expect(
      validateTestResultReport({ ...VALID_REPORT, cases: [{ status: 'passed' }] }).some((v) => v.path === '/cases[0].name'),
    ).toBe(true);
    expect(
      validateTestResultReport({ ...VALID_REPORT, cases: ['not-an-object'] }).some((v) => v.path === '/cases[0]'),
    ).toBe(true);
  });

  it('非对象输入（null/数组/字符串）→ 整体违规 /', () => {
    for (const bad of [null, [], 'report', 42]) {
      expect(validateTestResultReport(bad)).toEqual([{ path: '/', message: '必须是对象（TestResultReport）' }]);
    }
  });
});

describe('runL2 — test-result-report 规则（缺口⑪/⑫ 接入）', () => {
  it('全通过 + 覆盖率达标 → 通过', () => {
    const r = runL2({
      artifacts: [makeArtifact({ type: 'test-report' })],
      stageInputs: [],
      rules: ['test-result-report'],
      testReport: VALID_REPORT,
    });
    expect(r.passed).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it('failed>0 且未开放行 → 违规 + decision 空（GateChain 按 block，打回）', () => {
    const r = runL2({
      artifacts: [makeArtifact({ type: 'test-report' })],
      stageInputs: [],
      rules: ['test-result-report'],
      testReport: { ...VALID_REPORT, total: 10, passed: 9, failed: 1, passRate: 90 },
    });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toContain('测试未全通过（failed=1）');
    expect(r.violations.join(';')).toContain('需全通过或开阶段级放行');
    expect(r.decision).toBeUndefined(); // 阻断违规 → block
  });

  it('failed>0 + allowNonFullPass=true（页面开阶段级放行）→ 违规标红但 decision=flag（放行）', () => {
    const r = runL2({
      artifacts: [makeArtifact({ type: 'test-report' })],
      stageInputs: [],
      rules: ['test-result-report'],
      testReport: { ...VALID_REPORT, total: 10, passed: 9, failed: 1, passRate: 90 },
      allowNonFullPass: true,
    });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toContain('测试未全通过（failed=1）');
    expect(r.violations.join(';')).toContain('阶段级放行开关已开启');
    expect(r.decision).toBe('flag');
  });

  it('覆盖率不足（默认）→ 违规 + decision 空（block）', () => {
    const r = runL2({
      artifacts: [makeArtifact({ type: 'test-report' })],
      stageInputs: [],
      rules: ['test-result-report'],
      testReport: { ...VALID_REPORT, coverage: 50 },
    });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toContain('测试覆盖率 50% 低于门槛 80%');
    expect(r.decision).toBeUndefined();
  });

  it('覆盖率不足 + "flag-coverage" 尾参 → decision=flag（仅标红放行）', () => {
    const r = runL2({
      artifacts: [makeArtifact({ type: 'test-report' })],
      stageInputs: [],
      rules: ['test-result-report:flag-coverage'],
      testReport: { ...VALID_REPORT, coverage: 50 },
    });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toContain('仅标红，放行');
    expect(r.decision).toBe('flag');
  });

  it('覆盖率门槛参数可配：":70" 且 coverage=75 → 通过', () => {
    const r = runL2({
      artifacts: [makeArtifact({ type: 'test-report' })],
      stageInputs: [],
      rules: ['test-result-report:70'],
      testReport: { ...VALID_REPORT, coverage: 75 },
    });
    expect(r.passed).toBe(true);
  });

  it('报告结构非法（passRate 越界）→ 逐条违规 + decision 空（block）', () => {
    const r = runL2({
      artifacts: [makeArtifact({ type: 'test-report' })],
      stageInputs: [],
      rules: ['test-result-report'],
      testReport: { ...VALID_REPORT, passRate: 150 },
    });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toContain('/passRate');
    expect(r.violations.join(';')).toContain('0-100 百分比');
    expect(r.decision).toBeUndefined();
  });

  it('报告非对象 → 整体违规 /（block）', () => {
    const r = runL2({
      artifacts: [makeArtifact({ type: 'test-report' })],
      stageInputs: [],
      rules: ['test-result-report'],
      testReport: 'not-a-report',
    });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toContain('必须是对象（TestResultReport）');
    expect(r.decision).toBeUndefined();
  });

  it('声明了规则但缺 testReport 输入 → 违规（只严不松，无法验证即不通过）', () => {
    const r = runL2({
      artifacts: [makeArtifact({ type: 'test-report' })],
      stageInputs: [],
      rules: ['test-result-report'],
    });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toContain('缺少测试结果报告输入');
    expect(r.decision).toBeUndefined();
  });

  it('阻断优先级：allowNonFullPass 只豁免 failed，不豁免覆盖率不足（仍 block）', () => {
    const r = runL2({
      artifacts: [makeArtifact({ type: 'test-report' })],
      stageInputs: [],
      rules: ['test-result-report'],
      testReport: { ...VALID_REPORT, total: 10, passed: 9, failed: 1, passRate: 90, coverage: 50 },
      allowNonFullPass: true,
    });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toContain('测试覆盖率 50% 低于门槛 80%');
    expect(r.decision).toBeUndefined(); // 覆盖率阻断 → 不被放行 flag 降级
  });

  it('与其他 L2 规则共存：全通过 + git 完整 → 通过', () => {
    const r = runL2({
      artifacts: [makeArtifact({ type: 'test-report' })],
      stageInputs: [],
      rules: ['test-result-report', 'checksum-present'],
      testReport: VALID_REPORT,
    });
    expect(r.passed).toBe(true);
  });
});
