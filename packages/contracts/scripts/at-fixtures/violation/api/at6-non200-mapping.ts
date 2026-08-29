// AT-6 违规样例：把 GATE_BLOCKED 映射为 409（违反契约#3 修订 5：一律 200 业务体）
const STATUS_CODE: Record<string, number> = {
  SUCCESS: 200,
  GATE_BLOCKED: 409, // ✗ 非 200：门禁打回被塞进 4xx，网关/客户端可能自动重试或误报系统错误
  FAILED: 200,
  NEEDS_REVIEW: 200,
};

export function toHttpCode(status: string): number {
  return STATUS_CODE[status] ?? 500;
}
