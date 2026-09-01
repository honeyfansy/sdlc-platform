/**
 * L2 确定性规则单元测试 + driftCheck 纯函数测试。
 */

import { describe, expect, it } from 'vitest';
import { driftCheck, runL2 } from '../src/index.js';
import { makeArtifact } from './memory.js';

describe('driftCheck — based_on 漂移检测（纯函数）', () => {
  it('based_on 落后于上游最新版本 → stale=true + staleKeys', () => {
    const r = driftCheck({
      basedOn: { requirement: 'requirement@v1', architecture: 'architecture@v2' },
      upstreamLatest: { requirement: 'requirement@v2', architecture: 'architecture@v2' },
    });
    expect(r.stale).toBe(true);
    expect(r.staleKeys).toEqual(['requirement']);
  });

  it('与上游一致 → 不 stale', () => {
    const r = driftCheck({ basedOn: { requirement: 'requirement' }, upstreamLatest: { requirement: 'requirement' } });
    expect(r.stale).toBe(false);
    expect(r.staleKeys).toEqual([]);
  });

  it('键只登记在 based_on（上游无此键）→ 不 stale', () => {
    const r = driftCheck({ basedOn: { requirement: 'requirement' }, upstreamLatest: {} });
    expect(r.stale).toBe(false);
  });

  it('键只存在于上游（based_on 漏登记）→ 不 stale（登记缺失归 based-on-key 规则）', () => {
    const r = driftCheck({ basedOn: {}, upstreamLatest: { requirement: 'requirement' } });
    expect(r.stale).toBe(false);
  });

  it('空 based_on → 不 stale', () => {
    const r = driftCheck({ basedOn: {}, upstreamLatest: {} });
    expect(r.stale).toBe(false);
  });
});

describe('runL2 — 确定性规则', () => {
  it('无规则 → 通过', () => {
    const r = runL2({ artifacts: [makeArtifact()], stageInputs: [], rules: [] });
    expect(r.passed).toBe(true);
  });

  it('required-artifact-types：类型齐备 → 通过；缺失 → 违规', () => {
    const ok = runL2({
      artifacts: [makeArtifact({ type: 'req-doc' }), makeArtifact({ artifactId: 'art-2', type: 'arch-doc' })],
      stageInputs: [],
      rules: ['required-artifact-types:req-doc,arch-doc'],
    });
    expect(ok.passed).toBe(true);

    const bad = runL2({
      artifacts: [makeArtifact({ type: 'req-doc' })],
      stageInputs: [],
      rules: ['required-artifact-types:code'],
    });
    expect(bad.passed).toBe(false);
    expect(bad.violations.join(';')).toContain("缺少必需产物类型 'code'");
  });

  it('required-artifact-types：缺少参数 → 违规（不静默降严）', () => {
    const r = runL2({ artifacts: [makeArtifact()], stageInputs: [], rules: ['required-artifact-types'] });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toMatch(/缺少参数/);
  });

  it('based-on-key：产物 based_on 含键 → 通过；缺键 → 违规', () => {
    const ok = runL2({
      artifacts: [makeArtifact({}, { based_on: { requirement: 'REQ-001' } })],
      stageInputs: [],
      rules: ['based-on-key:requirement'],
    });
    expect(ok.passed).toBe(true);

    const bad = runL2({
      artifacts: [makeArtifact({}, { based_on: { requirement: 'REQ-001' } })],
      stageInputs: [],
      rules: ['based-on-key:architecture'],
    });
    expect(bad.passed).toBe(false);
    expect(bad.violations.join(';')).toContain("based_on 缺少键 'architecture'");
  });

  it('checksum-present：checksum 为空 → 违规', () => {
    const r = runL2({
      artifacts: [makeArtifact({ checksum: '' })],
      stageInputs: [],
      rules: ['checksum-present'],
    });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toContain('checksum 为空');
  });

  it('drift-check 规则：based_on 落后于上游 stageInputs → 违规', () => {
    const bad = runL2({
      artifacts: [makeArtifact({}, { based_on: { requirement: 'REQ-001' } })],
      stageInputs: [makeArtifact({ artifactId: 'requirement', type: 'req-doc', stage: 'requirement', version: 'v2' })],
      rules: ['drift-check'],
    });
    expect(bad.passed).toBe(false);
    expect(bad.violations.join(';')).toContain('based_on 落后');

    const ok = runL2({
      artifacts: [makeArtifact({}, { based_on: { requirement: 'v2' } })],
      stageInputs: [makeArtifact({ artifactId: 'requirement', type: 'req-doc', stage: 'requirement', version: 'v2' })],
      rules: ['drift-check'],
    });
    expect(ok.passed).toBe(true);
  });

  it('未知规则 → 违规（门禁只严不松）', () => {
    const r = runL2({ artifacts: [makeArtifact()], stageInputs: [], rules: ['no-such-rule'] });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toContain("未知 L2 规则 'no-such-rule'");
  });
});
