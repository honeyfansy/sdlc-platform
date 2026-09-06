/**
 * @dlc/api — 校验历史路由（缺口⑤：校验留痕 + 按需求查询 + diff 比对 + 下载导出）。
 *
 * 数据源 = @dlc/orc-flow 的 ValidationHistory 接缝（内存模式 = InMemoryValidationHistory，
 * Postgres 模式 = PostgresValidationHistory，由组合根 compose.ts 按 databaseUrl 装配注入）。
 *
 * 路由清单：
 *   GET /api/v1/validation-history?projectId=&stageId= → listByProject / listByStage
 *                                                       （历史，新→旧；projectId 必填，
 *                                                        stageId 可选精确过滤）
 *   GET /api/v1/validation-history/export?projectId=&format=json|csv
 *                                                     → 下载导出（Content-Disposition
 *                                                       attachment；JSON 直接返回数组，
 *                                                       CSV 为扁平行、UTF-8 BOM）
 *   GET /api/v1/validation-history/:id                 → get(id)（不存在 → 404）
 *
 * 注：/export 必须注册在 /:id 之前（否则 "export" 被当作 :id 捕获）。
 */
import type { FastifyInstance } from 'fastify';
import type { ValidationHistory, ValidationRecord } from '@dlc/orc-flow';
// 运行时 live binding：仅请求处理器内引用（模块求值期不读取），与 app.ts 的循环导入安全。
import { ApiResourceNotFoundError } from './app.js';

export interface ValidationHistoryRoutesDeps {
  validationHistory: ValidationHistory;
}

/** CSV 字段转义（RFC 4180）：含逗号/引号/换行的字段加双引号并转义内部引号。 */
function csvEscape(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/** 导出 CSV：一条记录一行（violations 以 | 拼接），UTF-8 BOM 便于 Excel 直接打开。 */
function toCsv(records: ValidationRecord[]): string {
  const header = [
    'id',
    'projectId',
    'stageId',
    'traceId',
    'outcome',
    'violations',
    'decidedBy',
    'timestamp',
    'artifactVersion',
  ];
  const lines = records.map((r) =>
    [
      r.id,
      r.projectId,
      r.stageId,
      r.traceId,
      r.outcome,
      r.violations.join(' | '),
      r.decidedBy,
      r.timestamp,
      r.artifactVersion ?? '',
    ]
      .map((v) => csvEscape(v))
      .join(','),
  );
  return `\uFEFF${header.join(',')}\n${lines.join('\n')}\n`;
}

/** 注册校验历史路由（在 buildApp 内调用，见 app.ts）。 */
export function registerValidationHistoryRoutes(
  app: FastifyInstance,
  deps: ValidationHistoryRoutesDeps,
): void {
  const { validationHistory } = deps;

  // =========================================================================
  // 列表（?projectId 必填；?stageId 可选 → listByProject / listByStage；新→旧）
  // =========================================================================

  app.get<{ Querystring: { projectId?: string; stageId?: string; page?: string; pageSize?: string } }>(
    '/api/v1/validation-history',
    async (request) => {
      const projectId = request.query.projectId?.trim();
      const stageId = request.query.stageId?.trim();
      if (projectId === undefined || projectId === '') {
        throw Object.assign(new Error('projectId 必填（按需求查询校验历史）'), {
          statusCode: 400,
        });
      }
      const page = Math.max(1, Number.parseInt(request.query.page ?? '1', 10) || 1);
      const pageSize = Math.min(100, Math.max(1, Number.parseInt(request.query.pageSize ?? '20', 10) || 20));
      const pagination = { limit: pageSize, offset: (page - 1) * pageSize };
      const byStage = stageId !== undefined && stageId !== '';
      const [items, total] = await Promise.all([
        byStage
          ? validationHistory.listByStage(projectId, stageId, pagination)
          : validationHistory.listByProject(projectId, pagination),
        byStage
          ? validationHistory.countByStage(projectId, stageId)
          : validationHistory.countByProject(projectId),
      ]);
      return { items, total, page, pageSize };
    },
  );

  // =========================================================================
  // 导出下载（?projectId 必填；?format=json|csv 默认 json；Content-Disposition attachment）
  // =========================================================================

  app.get<{ Querystring: { projectId?: string; format?: string } }>(
    '/api/v1/validation-history/export',
    async (request, reply) => {
      const projectId = request.query.projectId?.trim();
      if (projectId === undefined || projectId === '') {
        throw Object.assign(new Error('projectId 必填（按需求导出校验历史）'), {
          statusCode: 400,
        });
      }
      const records = await validationHistory.listByProject(projectId);
      const format = request.query.format === 'csv' ? 'csv' : 'json';
      const filename = `validation-history-${projectId}.${format}`;
      if (format === 'csv') {
        reply.header('Content-Type', 'text/csv; charset=utf-8');
        reply.header('Content-Disposition', `attachment; filename="${filename}"`);
        return toCsv(records);
      }
      reply.header('Content-Type', 'application/json; charset=utf-8');
      reply.header('Content-Disposition', `attachment; filename="${filename}"`);
      return records;
    },
  );

  // =========================================================================
  // 详情（校验历史查询入口；不存在 → 404）
  // =========================================================================

  app.get<{ Params: { id: string } }>('/api/v1/validation-history/:id', async (request) => {
    const record = await validationHistory.get(request.params.id);
    if (record === undefined) {
      throw new ApiResourceNotFoundError(`校验记录不存在: ${request.params.id}`);
    }
    return record;
  });
}
