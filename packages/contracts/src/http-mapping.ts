/**
 * AT-6 HTTP 映射契约 — GATE_BLOCKED 一律走 200 业务体（契约#3 修订 5，C1~C5 硬约束）
 *
 * 定案依据：《Phase6-FR06封口-L3block工程条款与GATE_BLOCKED-HTTP映射.md》§二：
 *  - GATE_BLOCKED / FAILED / NEEDS_REVIEW 三类业务结果一律 HTTP 200，状态编码在业务体 StageResult.status；
 *  - HTTP 状态码只表达协议/传输层结果（2xx 在所有网关/LB/客户端语义下永不自动重试——结构性满足 QC-05）；
 *  - 否决 409/422（语义错位 + 4xx 统一错误链误报门禁打回 + 4xx 重试依赖中间件配置不可强制）。
 *
 * 任何把业务状态映射为非 2xx 的实现都会同时被：
 *  1) 本模块单测（tests/at6.http-mapping.test.ts）拦截；
 *  2) scripts/architecture-check.ts AT-6 静态扫描拦截（业务状态与 4xx 同现）。
 */

/** StageResult.status 四值（与 stage-result.schema.json 枚举一致） */
export const STAGE_RESULT_STATUSES = ['SUCCESS', 'FAILED', 'GATE_BLOCKED', 'NEEDS_REVIEW'] as const;
export type StageResultStatus = (typeof STAGE_RESULT_STATUSES)[number];

/**
 * 业务结果 → HTTP 状态码。契约#3 修订 5：恒为 200。
 * 注意：业务体须携带 status 字段（StageResult.status），HTTP 码只表达传输层结果。
 */
export const STAGE_RESULT_HTTP: Record<StageResultStatus, number> = {
  SUCCESS: 200,
  FAILED: 200,
  GATE_BLOCKED: 200,
  NEEDS_REVIEW: 200,
};

export function isStageResultStatus(value: unknown): value is StageResultStatus {
  return typeof value === 'string' && (STAGE_RESULT_STATUSES as readonly string[]).includes(value);
}

export function mapStageResultToHttp(status: StageResultStatus): number {
  const code = STAGE_RESULT_HTTP[status];
  if (code === undefined) {
    throw new RangeError(`未知 StageResult.status: ${String(status)}（契约#1 枚举：${STAGE_RESULT_STATUSES.join('/')}）`);
  }
  if (code !== 200) {
    // 防御：契约表被误改时，单测与静态扫描双保险
    throw new RangeError(`AT-6 违约：业务状态 ${status} 被映射为 HTTP ${code}（契约#3 修订 5：一律 200 业务体）`);
  }
  return code;
}
