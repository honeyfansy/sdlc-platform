/**
 * M-ORC-04 产物契约库 — 版本串解析与递增。
 *
 * 支持的版本格式（契约#2 语义：每次修订 +1；打回重执行递增）：
 *   1. 单段整数：`v<N>`                   如 v1 → v2、v9 → v10
 *   2. 多段数字：`v<M>.<N>[.<P>…]`         如 v1.0.0 → v1.1.0、v1.0 → v1.1
 *
 * 递增规则（REPORT.md 有完整记录）：
 *   - 单段 `vN`：整数 +1（v1 → v2）。
 *   - 多段 `vM.N.P…`：修订位取第 2 段（minor）+1，其后各段归零 —— 与契约示例
 *     "v1.0.0 → v1.1.0" 一致（patch 视为细节位，修订时归零）。
 *   - 输出统一不带前导零（v01 → 解析为 1 → 输出 v1）。
 *   - 不支持任何其他格式（如 `v`、`1`、`draft`、`v1.2.x`）→ 抛 ArtifactVersionError。
 */
import { ArtifactVersionError } from './errors.js';

const SINGLE_RE = /^v(\d+)$/;
const DOTTED_RE = /^v(\d+)(?:\.(\d+))+$/;

/** 版本串是否为受支持格式（vN / vM.N[.P…]） */
export function isSupportedVersion(version: string): boolean {
  return SINGLE_RE.test(version) || DOTTED_RE.test(version);
}

/** 解析版本串为数字段数组；格式不支持时抛 ArtifactVersionError */
export function parseVersion(version: string): number[] {
  if (!isSupportedVersion(version)) {
    throw new ArtifactVersionError(
      `不支持的版本格式: "${version}"（支持 vN 或 vM.N[.P…]，如 v1 / v1.0.0）`,
    );
  }
  return version.slice(1).split('.').map((s) => Number(s));
}

/** 版本递增：单段整数 +1；多段第 2 段（minor）+1 且其后归零。格式不支持时抛 ArtifactVersionError */
export function incrementVersion(version: string): string {
  const segments = parseVersion(version);
  if (segments.length === 1) {
    segments[0] = (segments[0] as number) + 1;
  } else {
    segments[1] = (segments[1] as number) + 1;
    for (let i = 2; i < segments.length; i++) segments[i] = 0;
  }
  return `v${segments.join('.')}`;
}
