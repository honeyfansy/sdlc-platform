/**
 * G-12 契约版本校验单元测试：meta-header.contractVersion 与 CONTRACT_VERSION
 * 主版本比较，不兼容拦截（防个人工具版本漂移）。
 *
 * 覆盖：主版本兼容判定规则（相等 / 同主版本不同写法 / 主版本不同 / 无法解析），
 * 以及 runL1 端到端拦截行为（兼容通过、不兼容打回、缺失版本由非空校验拦截）。
 */

import { describe, expect, it } from 'vitest';
import { CONTRACT_VERSION } from '@dlc/contracts';
import { isContractVersionCompatible, runL1 } from '../src/index.js';
import { makeArtifact } from './memory.js';

describe('isContractVersionCompatible — 主版本比较规则（G-12）', () => {
  it('与当前契约版本完全相等 → 兼容', () => {
    expect(isContractVersionCompatible(CONTRACT_VERSION)).toBe(true);
    expect(isContractVersionCompatible('v1', 'v1')).toBe(true);
  });

  it('同主版本不同写法（vN 与 semver）→ 兼容', () => {
    // 默认产物 '1.0.0' 与 CONTRACT_VERSION 'v1' 主版本相同（1）→ 兼容
    expect(isContractVersionCompatible('1.0.0')).toBe(true);
    expect(isContractVersionCompatible('1.2.3')).toBe(true);
    expect(isContractVersionCompatible('v1.3.2')).toBe(true);
  });

  it('主版本不同 → 不兼容拦截', () => {
    expect(isContractVersionCompatible('v2')).toBe(false);
    expect(isContractVersionCompatible('2.0.0')).toBe(false);
    expect(isContractVersionCompatible('v0')).toBe(false);
    // 当前契约若升到 v2，v1 产物同样不兼容（双侧比较）
    expect(isContractVersionCompatible('v1', 'v2')).toBe(false);
  });

  it('无法解析主版本 → 不兼容（门禁只严不松）', () => {
    expect(isContractVersionCompatible('')).toBe(false);
    expect(isContractVersionCompatible('latest')).toBe(false);
    expect(isContractVersionCompatible('abc')).toBe(false);
  });
});

describe('runL1 — G-12 契约版本校验拦截', () => {
  it('契约版本与当前主版本一致（v1 / 默认 1.0.0）→ 通过', () => {
    expect(runL1([makeArtifact({}, { contractVersion: 'v1' })]).passed).toBe(true);
    expect(runL1([makeArtifact()]).passed).toBe(true);
  });

  it('同主版本不同写法（1.2.3）→ 通过', () => {
    const r = runL1([makeArtifact({}, { contractVersion: '1.2.3' })]);
    expect(r.passed).toBe(true);
    expect(r.errors).toEqual([]);
  });

  it('不兼容版本（v2）→ L1 拦截，错误提示「产物契约版本 X 与当前 Y 不兼容」', () => {
    const r = runL1([makeArtifact({}, { contractVersion: 'v2' })]);
    expect(r.passed).toBe(false);
    const joined = r.errors.join(';');
    expect(joined).toMatch(new RegExp(`产物契约版本 v2 与当前 ${CONTRACT_VERSION} 不兼容`));
  });

  it('缺失版本（空字符串）→ 非空校验拦截（不叠加不兼容错误）', () => {
    const r = runL1([makeArtifact({}, { contractVersion: '' })]);
    expect(r.passed).toBe(false);
    const joined = r.errors.join(';');
    expect(joined).toMatch(/contractVersion 非空/);
    expect(joined).not.toMatch(/不兼容/);
  });

  it('多产物其一版本不兼容 → 整体打回，逐条列出违规产物', () => {
    const r = runL1([
      makeArtifact({ artifactId: 'art-good' }),
      makeArtifact({ artifactId: 'art-bad' }, { contractVersion: 'v2' }),
    ]);
    expect(r.passed).toBe(false);
    const joined = r.errors.join(';');
    expect(joined).toMatch(/art-bad/);
    expect(joined).toMatch(/不兼容/);
  });
});
