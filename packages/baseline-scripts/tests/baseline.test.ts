/**
 * @dlc/baseline-scripts — 度量基线实物化单测（WBS 2.4）。
 *
 * 运行：node --test tests/（Node >= 24 type stripping；不依赖 vitest/安装）。
 * 覆盖：pickBaselineStrategy / computeTraceabilityScore / computeDefectLeakage /
 *       baselineGrade / buildBaselineFile（含显式策略物化路径）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  pickBaselineStrategy,
  computeTraceabilityScore,
  computeDefectLeakage,
  baselineGrade,
  buildBaselineFile,
  buildBaselineFileFromStrategy,
} from '../src/index.ts';

/** 浮点容差断言（百分比由除法×100 得到，个别值存在二进制表示误差） */
function closeTo(actual: number, expected: number, eps = 1e-9): void {
  assert.ok(Math.abs(actual - expected) <= eps, `期望 ${expected} ± ${eps}，实际 ${actual}`);
}

test('pickBaselineStrategy：A 历史缺陷库回溯优先（即便同时有人工快照）', () => {
  assert.equal(pickBaselineStrategy({ hasHistoricalDefects: true, hasManualSnapshot: false }), 'A');
  assert.equal(pickBaselineStrategy({ hasHistoricalDefects: true, hasManualSnapshot: true }), 'A');
});

test('pickBaselineStrategy：仅人工快照 → B；皆无 → C（首双周显式基线）', () => {
  assert.equal(pickBaselineStrategy({ hasHistoricalDefects: false, hasManualSnapshot: true }), 'B');
  assert.equal(pickBaselineStrategy({ hasHistoricalDefects: false, hasManualSnapshot: false }), 'C');
});

test('computeTraceabilityScore：traceable/total 输出百分比 + clamp [0,100]', () => {
  closeTo(computeTraceabilityScore({ totalRequirements: 10, traceableArtifacts: 5 }), 50);
  closeTo(computeTraceabilityScore({ totalRequirements: 4, traceableArtifacts: 1 }), 25);
  closeTo(computeTraceabilityScore({ totalRequirements: 10, traceableArtifacts: 0 }), 0);
  closeTo(computeTraceabilityScore({ totalRequirements: 4, traceableArtifacts: 4 }), 100);
  // 异常输入：total=0 → 0（防除零）；traceable>total → clamp 100%
  closeTo(computeTraceabilityScore({ totalRequirements: 0, traceableArtifacts: 3 }), 0);
  closeTo(computeTraceabilityScore({ totalRequirements: 5, traceableArtifacts: 12 }), 100);
});

test('computeDefectLeakage：postRelease/total 百分比', () => {
  closeTo(computeDefectLeakage({ postReleaseDefects: 3, totalDefects: 20 }), 15);
  closeTo(computeDefectLeakage({ postReleaseDefects: 1, totalDefects: 4 }), 25);
  closeTo(computeDefectLeakage({ postReleaseDefects: 0, totalDefects: 20 }), 0);
  closeTo(computeDefectLeakage({ postReleaseDefects: 20, totalDefects: 20 }), 100);
  // 异常输入：total=0 → 0；postRelease>total → clamp 100%
  closeTo(computeDefectLeakage({ postReleaseDefects: 1, totalDefects: 0 }), 0);
  closeTo(computeDefectLeakage({ postReleaseDefects: 30, totalDefects: 20 }), 100);
});

test('baselineGrade：delta=current-baseline；deltaPct=(delta/baseline)*100；improved=delta<0', () => {
  const improved = baselineGrade({ current: 8, baseline: 10 });
  assert.equal(improved.delta, -2);
  assert.equal(improved.improved, true, '泄漏下降 = 改善');
  closeTo(improved.deltaPct, -20);

  const worse = baselineGrade({ current: 12, baseline: 10 });
  assert.equal(worse.delta, 2);
  assert.equal(worse.improved, false);
  closeTo(worse.deltaPct, 20);

  const same = baselineGrade({ current: 10, baseline: 10 });
  assert.equal(same.delta, 0);
  assert.equal(same.improved, false);
  closeTo(same.deltaPct, 0);

  // baseline=0 除零守卫：deltaPct 取 0，delta/improved 照常
  const zero = baselineGrade({ current: 5, baseline: 0 });
  assert.equal(zero.delta, 5);
  assert.equal(zero.improved, false);
  closeTo(zero.deltaPct, 0);
});

test('buildBaselineFile：三选一自动计算 + 度量快照物化为可复算 BaselineFile', () => {
  const input = {
    hasHistoricalDefects: false,
    hasManualSnapshot: false,
    metrics: { traceability: 85, defectLeakage: 12 },
    generatedAt: '2025-01-01T00:00:00.000Z',
  };
  const file = buildBaselineFile(input);
  assert.equal(file.strategy, 'C');
  assert.equal(file.strategyLabel, '首双周显式基线（混合）');
  assert.ok(file.note.includes('混合基线'), 'C 基线 note 必须显式标注"混合基线"');
  assert.ok(file.note.includes('C'), 'note 应说明命中策略 C');
  assert.equal(file.generatedAt, '2025-01-01T00:00:00.000Z');
  assert.deepEqual(file.metrics, { traceability: 85, defectLeakage: 12 });

  // 度量快照为内部拷贝：输入对象后续突变不影响已物化文件（可复算一致性）
  input.metrics.traceability = 0;
  assert.equal(file.metrics.traceability, 85);
});

test('buildBaselineFile：A/B note 正常（不标混合）；显式策略物化（CLI --strategy 路径）', () => {
  const a = buildBaselineFile({ hasHistoricalDefects: true, hasManualSnapshot: false, metrics: {} });
  assert.equal(a.strategy, 'A');
  assert.equal(a.strategyLabel, '历史缺陷库回溯');
  assert.ok(!a.note.includes('混合基线'), 'A 基线不应标注混合');
  assert.ok(a.note.includes('A'));

  const b = buildBaselineFile({ hasHistoricalDefects: false, hasManualSnapshot: true, metrics: {} });
  assert.equal(b.strategy, 'B');
  assert.equal(b.strategyLabel, '人工快照（≥2周）');
  assert.ok(!b.note.includes('混合基线'), 'B 基线不应标注混合');

  const explicit = buildBaselineFileFromStrategy({
    strategy: 'A',
    metrics: { traceability: 90 },
    generatedAt: '2025-02-02T00:00:00.000Z',
  });
  assert.equal(explicit.strategy, 'A');
  assert.equal(explicit.generatedAt, '2025-02-02T00:00:00.000Z');
  assert.deepEqual(explicit.metrics, { traceability: 90 });
});
