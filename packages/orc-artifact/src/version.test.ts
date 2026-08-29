/**
 * 版本递增解析（v1→v2 / v1.0.0→v1.1.0）单测。
 * 规则见 src/version.ts 与 REPORT.md。
 */
import { describe, expect, it } from 'vitest';
import { ArtifactVersionError } from './errors.js';
import { incrementVersion, isSupportedVersion, parseVersion } from './version.js';

describe('version: isSupportedVersion', () => {
  it('接受 vN 与 vM.N[.P…]', () => {
    for (const ok of ['v1', 'v42', 'v0', 'v1.0', 'v1.0.0', 'v2.3.4', 'v1.0.0.0']) {
      expect(isSupportedVersion(ok), ok).toBe(true);
    }
  });

  it('拒绝非数字/缺 v 前缀/空串等', () => {
    for (const bad of ['', 'v', '1', 'V1', 'v-1', 'v1.', 'v1.x', 'v1.2.3.4x', 'draft', '@v1']) {
      expect(isSupportedVersion(bad), bad).toBe(false);
    }
  });
});

describe('version: incrementVersion', () => {
  it('单段整数 +1：v1→v2、v9→v10、v0→v1', () => {
    expect(incrementVersion('v1')).toBe('v2');
    expect(incrementVersion('v9')).toBe('v10');
    expect(incrementVersion('v0')).toBe('v1');
  });

  it('多段修订位 = 第 2 段（minor）+1，其后归零：v1.0.0→v1.1.0、v2.3.4→v2.4.0、v1.0→v1.1', () => {
    expect(incrementVersion('v1.0.0')).toBe('v1.1.0');
    expect(incrementVersion('v2.3.4')).toBe('v2.4.0');
    expect(incrementVersion('v1.0')).toBe('v1.1');
    expect(incrementVersion('v1.0.0.0')).toBe('v1.1.0.0');
  });

  it('minor 进位不破坏 major：v1.9.9→v1.10.0', () => {
    expect(incrementVersion('v1.9.9')).toBe('v1.10.0');
  });

  it('不支持格式抛 ArtifactVersionError', () => {
    for (const bad of ['', 'v', '1', 'draft', 'v1.x']) {
      expect(() => incrementVersion(bad), bad).toThrow(ArtifactVersionError);
    }
  });
});

describe('version: parseVersion', () => {
  it('解析为数字段', () => {
    expect(parseVersion('v1')).toEqual([1]);
    expect(parseVersion('v1.0.0')).toEqual([1, 0, 0]);
  });

  it('不支持格式抛 ArtifactVersionError', () => {
    expect(() => parseVersion('v1.2.x')).toThrow(ArtifactVersionError);
  });
});
