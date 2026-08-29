/**
 * S0-5 契约回归 — contractVersion 版本管理
 *
 * 规则（项目定案，见《契约冻结方案-S0.md》§六 S0-5）：
 *   - major 递增：破坏性变更（字段删除/类型变更/必填集合变动/枚举收缩/约束收紧）
 *   - minor 递增：向后兼容变更（新增可选字段/枚举扩张/约束放宽）
 *   - patch 递增：无签名变化（仅描述/文档类改动，如 title/description/changelog）
 * 版本号格式：X.Y.Z（无 v 前缀，如 1.0.0）；与 template-ref/flow-template 的
 * version pattern（^v[0-9]+\.[0-9]+\.[0-9]+$）展示时互补（展示 vX.Y.Z）。
 */

export type BumpLevel = 'major' | 'minor' | 'patch' | 'none';

export interface VersionParts {
  major: number;
  minor: number;
  patch: number;
}

/** 解析版本号 "X.Y.Z"（容忍 v 前缀与多余空白） */
export function parseVersion(v: string): VersionParts {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
  if (!m) throw new Error(`非法 contractVersion: "${v}"（期望 X.Y.Z，如 1.0.0）`);
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

/** 格式化版本号（无 v 前缀） */
export function formatVersion(p: VersionParts): string {
  return `${p.major}.${p.minor}.${p.patch}`;
}

/** 按级别递增版本号 */
export function bumpVersion(v: string, level: Exclude<BumpLevel, 'none'>): string {
  const p = parseVersion(v);
  if (level === 'major') return formatVersion({ major: p.major + 1, minor: 0, patch: 0 });
  if (level === 'minor') return formatVersion({ major: p.major, minor: p.minor + 1, patch: 0 });
  return formatVersion({ major: p.major, minor: p.minor, patch: p.patch + 1 });
}

/**
 * 根据兼容性检查结果推荐版本递增级别。
 * @param breakingCount 破坏性变更数
 * @param compatibleCount 兼容性变更数
 * @param signatureChanged 是否有任何签名变化
 */
export function recommendBump(breakingCount: number, compatibleCount: number, signatureChanged: boolean): BumpLevel {
  if (breakingCount > 0) return 'major';
  if (compatibleCount > 0) return 'minor';
  if (signatureChanged) return 'patch';
  return 'none';
}
