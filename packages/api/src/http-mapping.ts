/**
 * @dlc/api — AT-6 HTTP 映射（业务状态一律 200 业务体）。
 *
 * 依据《契约冻结方案-S0.md》AT-6 / contracts http-mapping.ts（契约#3 修订 5，C1~C5）：
 *  - StageResult.status 四值（SUCCESS/FAILED/GATE_BLOCKED/NEEDS_REVIEW）→ 恒 200，
 *    状态编码在业务体 status 字段，HTTP 码只表达传输层结果；
 *  - StageState.status（契约#2，7 态）同为业务状态 → 一律 200；
 *  - HTTP 非 2xx 只用于：请求体 schema 校验失败（Fastify → 400）、AT-5 requestId 语义非法
 *    （422）、未知资源/未启动项目（404）、状态守卫冲突（409）—— 与业务状态无关。
 *
 * 静态防线：本文件任何「业务状态与 4xx/5xx 同现」的行都会被 arch:check AT-6 拦截。
 */
import {
  mapStageResultToHttp,
  STAGE_RESULT_STATUSES,
  type StageResultStatus,
} from '@dlc/contracts';

/** StageState.status 7 态（业务状态；pipeline.json 消费，无 HTTP 语义）。 */
const STAGE_STATE_BUSINESS = new Set([
  'pending',
  'in-progress',
  'needs-review',
  'done',
  'blocked',
  'failed',
  'skipped',
]);

/**
 * 业务状态 → HTTP 状态码（AT-6：一律 200）。
 * 同时覆盖契约#1 StageResult.status 与契约#2 StageState.status；
 * 未知状态抛 RangeError（防御：契约枚举被误改时立即暴露）。
 */
export function stageStatusToHttp(status: string): number {
  if ((STAGE_RESULT_STATUSES as readonly string[]).includes(status)) {
    return mapStageResultToHttp(status as StageResultStatus); // 四值恒 200（contracts 权威映射）
  }
  if (STAGE_STATE_BUSINESS.has(status)) {
    return 200;
  }
  throw new RangeError(
    `未知业务状态: ${String(status)}（契约#1 四值 / 契约#2 七态均属业务状态，AT-6 一律 200）`,
  );
}
