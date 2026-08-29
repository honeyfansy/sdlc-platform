// AT-6 合规样例：GATE_BLOCKED/FAILED/NEEDS_REVIEW 一律 200 业务体，状态编码在 body.status（契约#3 修订 5）
const STATUS_CODE: Record<string, number> = {
  SUCCESS: 200,
  GATE_BLOCKED: 200, // ✓ 业务结果编码在业务体 StageResult.status
  FAILED: 200,
  NEEDS_REVIEW: 200,
};

export function toHttpCode(status: string): number {
  return STATUS_CODE[status] ?? 500;
}
