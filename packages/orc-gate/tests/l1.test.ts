/**
 * L1 规范检查单元测试：metaHeader 必检 + artifact 基本字段非空 + 可选额外 schema。
 */

import { describe, expect, it } from 'vitest';
import { runL1 } from '../src/index.js';
import { makeArtifact } from './memory.js';

describe('runL1 — metaHeader 规范（ContractValidator）', () => {
  it('合法产物通过', () => {
    const r = runL1([makeArtifact()]);
    expect(r.passed).toBe(true);
    expect(r.errors).toEqual([]);
  });

  it('based_on 缺失 → L1 打回（缺字段=L1 打回）', () => {
    const r = runL1([makeArtifact({}, { based_on: undefined as unknown as Record<string, string> })]);
    expect(r.passed).toBe(false);
    expect(r.errors.join(';')).toMatch(/based_on/);
  });

  it('contractVersion 为空字符串 → 打回（非空）', () => {
    const r = runL1([makeArtifact({}, { contractVersion: '' })]);
    expect(r.passed).toBe(false);
    expect(r.errors.join(';')).toMatch(/contractVersion/);
  });

  it('generated_at 非法 date-time → 打回', () => {
    const r = runL1([makeArtifact({}, { generated_at: '2026-08-29' })]);
    expect(r.passed).toBe(false);
    expect(r.errors.join(';')).toMatch(/generated_at/);
  });

  it('metaHeader 整体缺失 → 打回', () => {
    const artifact = makeArtifact();
    delete (artifact as { metaHeader?: unknown }).metaHeader;
    const r = runL1([artifact]);
    expect(r.passed).toBe(false);
    expect(r.errors.join(';')).toMatch(/metaHeader/);
  });
});

describe('runL1 — artifact 基本字段非空', () => {
  it('artifactId 为空 → 打回', () => {
    const r = runL1([makeArtifact({ artifactId: '' })]);
    expect(r.passed).toBe(false);
    expect(r.errors.join(';')).toMatch(/artifactId/);
  });

  it('checksum 为空 → 打回', () => {
    const r = runL1([makeArtifact({ checksum: '' })]);
    expect(r.passed).toBe(false);
    expect(r.errors.join(';')).toMatch(/checksum/);
  });

  it('type/stage 缺失 → 打回', () => {
    const r = runL1([makeArtifact({ type: '', stage: '' })]);
    expect(r.passed).toBe(false);
    expect(r.errors.join(';')).toMatch(/type/);
    expect(r.errors.join(';')).toMatch(/stage/);
  });

  it('多产物其一不合法 → 整体打回，errors 逐条列出', () => {
    const r = runL1([makeArtifact(), makeArtifact({ artifactId: 'art-bad', checksum: '' })]);
    expect(r.passed).toBe(false);
    expect(r.errors.length).toBeGreaterThanOrEqual(1);
    expect(r.errors.join(';')).toMatch(/art-bad/);
  });
});

describe('runL1 — 可选额外 schema（GateConfig.l1.schema）', () => {
  it('配置 artifact-ref.schema.json：合法产物通过', () => {
    const r = runL1([makeArtifact()], 'artifact-ref.schema.json');
    expect(r.passed).toBe(true);
  });

  it('配置 artifact-ref.schema.json：version 非法（非 vN）→ 打回', () => {
    const r = runL1([makeArtifact({ version: '1.0.0' })], 'artifact-ref.schema.json');
    expect(r.passed).toBe(false);
    expect(r.errors.join(';')).toMatch(/version/);
  });

  it('配置未知 schema 名 → 打回（门禁只严不松）', () => {
    const r = runL1([makeArtifact()], 'nope.schema.json');
    expect(r.passed).toBe(false);
    expect(r.errors.join(';')).toMatch(/未注册/);
  });
});
