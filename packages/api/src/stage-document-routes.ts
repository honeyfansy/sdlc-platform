/**
 * @dlc/api — 阶段文档路由（缺口②：人上传/粘贴文档到阶段，文档驱动 SDLC）。
 *
 * 语义（契约已冻结）：每个阶段一份独立文档，产品随时上传（file）/ 粘贴（paste）二选一；
 * 每次上传/粘贴生成一条新记录（追加式历史），id 服务端生成、version 按阶段自动 v1 / 递增。
 * 数据源 = @dlc/org 的 stageDocuments 子仓储（InMemory/Postgres 双实现）。
 *
 * 路由清单：
 *   POST /api/v1/requirements/:requirementId/stages/:stageId/documents → save
 *        （body：title/content/contentType/uploadedBy；contentType 仅 paste|file）
 *   GET  /api/v1/requirements/:requirementId/stages/:stageId/documents → listByStage（历史，新→旧）
 *   GET  /api/v1/requirements/:requirementId/stages/:stageId/documents/latest
 *        → latestByStage（不存在 → 404 ApiResourceNotFoundError）
 */
import type { FastifyInstance } from 'fastify';
import type { OrgRepository, StageDocument } from '@dlc/org';
// 运行时 live binding：仅请求处理器内引用（模块求值期不读取），与 app.ts 的循环导入安全。
import { ApiResourceNotFoundError } from './app.js';

export interface StageDocumentRoutesDeps {
  org: OrgRepository;
}

function uuid(): string {
  return crypto.randomUUID();
}

function now(): string {
  return new Date().toISOString();
}

/** 请求体最小字段断言，避免 undefined 穿透（与 org-routes.requireString 同款）。 */
function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw Object.assign(new Error(`${field} 必填`), { statusCode: 400 });
  }
  return value.trim();
}

/** 下一版本号：该阶段已有文档 → v{max+1}；无 → v1。 */
function nextVersion(existing: StageDocument[]): string {
  const max = existing.reduce<number>((acc, d) => {
    if (d.version === undefined) return acc;
    const n = Number.parseInt(d.version.replace(/^v/i, ''), 10);
    return Number.isNaN(n) ? acc : Math.max(acc, n);
  }, 0);
  return `v${max + 1}`;
}

/** 注册阶段文档路由（在 buildApp 内调用，见 app.ts）。 */
export function registerStageDocumentRoutes(
  app: FastifyInstance,
  deps: StageDocumentRoutesDeps,
): void {
  const { org } = deps;

  // =========================================================================
  // 上传 / 粘贴文档（追加式历史：id 服务端生成，version 自动 v1 / 递增）
  // =========================================================================

  app.post<{ Params: { requirementId: string; stageId: string } }>(
    '/api/v1/requirements/:requirementId/stages/:stageId/documents',
    { preHandler: app.requireAuth },
    async (request) => {
      const { requirementId, stageId } = request.params;
      const body = (request.body ?? {}) as {
        title?: unknown;
        content?: unknown;
        contentType?: unknown;
        uploadedBy?: unknown;
      };
      const title = requireString(body.title, 'title');
      const content = requireString(body.content, 'content');
      const contentType =
        body.contentType === 'paste' || body.contentType === 'file'
          ? body.contentType
          : undefined;
      if (contentType === undefined) {
        throw Object.assign(new Error('contentType 必填（paste / file）'), { statusCode: 400 });
      }
      const uploadedBy = requireString(body.uploadedBy, 'uploadedBy');

      // version 按阶段递增：先取历史再算下一号（追加式，不覆盖旧记录）
      const existing = await org.stageDocuments.listByStage(requirementId, stageId);
      const doc: StageDocument = {
        id: uuid(),
        requirementId,
        stageId,
        title,
        content,
        contentType,
        uploadedBy,
        uploadedAt: now(),
        version: nextVersion(existing),
      };
      await org.stageDocuments.save(doc);
      return doc;
    },
  );

  // =========================================================================
  // 历史列表（该需求该阶段的全部文档，新→旧）
  // =========================================================================

  app.get<{ Params: { requirementId: string; stageId: string } }>(
    '/api/v1/requirements/:requirementId/stages/:stageId/documents',
    async (request) =>
      org.stageDocuments.listByStage(request.params.requirementId, request.params.stageId),
  );

  // =========================================================================
  // 最新文档（当前阶段文档；不存在 → 404）
  // =========================================================================

  app.get<{ Params: { requirementId: string; stageId: string } }>(
    '/api/v1/requirements/:requirementId/stages/:stageId/documents/latest',
    async (request) => {
      const doc = await org.stageDocuments.latestByStage(
        request.params.requirementId,
        request.params.stageId,
      );
      if (doc === undefined) {
        throw new ApiResourceNotFoundError(
          `阶段文档不存在: ${request.params.requirementId}/${request.params.stageId}`,
        );
      }
      return doc;
    },
  );
}
