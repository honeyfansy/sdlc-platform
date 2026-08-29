/**
 * AT-5 运行时断言 — 写命令必须携带 requestId（FR-01 / 契约#12 CommandEnvelope）
 *
 * 静态检查见 scripts/architecture-check.ts（schema required）；
 * 本模块提供运行时防线：Fastify/API 接收写命令（approve/reject/request-changes/retry-stage）
 * 时调用 assertRequestId，缺失/格式非法立即拒绝（FR-01 负面检查：写命令无 requestId → 422）。
 *
 * requestId 规则（FR-01 定案）：内容哈希 sha256(...)[:32]，32 位十六进制，不含 timestamp。
 */

/** CommandEnvelope.requestId 的 JSON Schema pattern */
export const REQUEST_ID_PATTERN = /^[a-fA-F0-9]{32}$/;

export interface WriteCommandLike {
  requestId?: unknown;
  action?: unknown;
  [key: string]: unknown;
}

export function isValidRequestId(value: unknown): value is string {
  return typeof value === 'string' && REQUEST_ID_PATTERN.test(value);
}

/**
 * 断言写命令携带合法 requestId。
 * @param command 写命令对象（CommandEnvelope 形状）
 * @param context 错误上下文（如 `approve('stage-1')` 或请求 path），用于定位
 * @returns 合法的 requestId 字符串
 * @throws TypeError 缺失或格式非法
 */
export function assertRequestId(command: WriteCommandLike, context = 'write-command'): string {
  if (!('requestId' in command) || command.requestId === undefined || command.requestId === null) {
    throw new TypeError(`AT-5 ${context}: 写命令缺少 requestId（FR-01：写命令必须携带 requestId）`);
  }
  if (typeof command.requestId !== 'string') {
    throw new TypeError(`AT-5 ${context}: requestId 必须是字符串，收到 ${typeof command.requestId}`);
  }
  if (!REQUEST_ID_PATTERN.test(command.requestId)) {
    throw new TypeError(
      `AT-5 ${context}: requestId 必须是 32 位十六进制内容哈希（不含 timestamp），收到 "${command.requestId}"`,
    );
  }
  return command.requestId;
}
