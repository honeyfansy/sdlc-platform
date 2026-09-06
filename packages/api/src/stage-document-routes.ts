/**
 * @dlc/api — 阶段文档路由（缺口②：人上传/粘贴文档到阶段，文档驱动 SDLC）。
 *
 * 语义（批次3 #4：#4 多类型/多篇演进，向后兼容）：
 *  - 每阶段可配置多类文档类型 docType（模板阶段 docTypes[].key，如 schema-doc / spec-doc）；
 *  - 同 docType 下可多篇（docKey：同篇多次上传/粘贴共享，篇内版本链 version 递增）；
 *  - POST 每次 = 新建篇（docKey 缺省）或向既有篇追加版本（docKey 提供）；version 按篇递增；
 *  - docName：上传 = 原文件名；粘贴 = 自定义标题（前端必填，服务端也校验非空回退 title）；
 *  - GET documents 返回该阶段全部（含各 docType/docKey/版本，新→旧），前端按 docType/docKey 分组；
 *  - GET documents/latest 保持兼容（该阶段最新一条，旧用法）。
 * 数据源 = @dlc/org 的 stageDocuments 子仓储（InMemory/Postgres 双实现）。
 *
 * 路由清单：
 *   POST .../documents（body：title/content/contentType/uploadedBy/docType?/docKey?/docName?）
 *   GET  .../documents                    → listByStage（历史，新→旧）
 *   GET  .../documents/latest             → latestByStage（不存在 → 404）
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

/** 可选字符串：空/undefined → undefined。 */
function optionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.trim();
  return v === '' ? undefined : v;
}

/** 下一版本号：同篇（requirement+stage+docKey）已有版本 → v{max+1}；无 → v1。 */
function nextVersion(existing: StageDocument[], docKey: string): string {
  const max = existing.reduce<number>((acc, d) => {
    if ((d.docKey ?? d.id) !== docKey) return acc;
    if (d.version === undefined) return acc;
    const n = Number.parseInt(d.version.replace(/^v/i, ''), 10);
    return Number.isNaN(n) ? acc : Math.max(acc, n);
  }, 0);
  return `v${max + 1}`;
}

/** 注册阶段文档路由（在 buildApp 内调用，见 app.ts）。 */

/**
 * 文档类型（docType/docKey/docName）归一化：旧数据（无字段）→ docType='default'、docKey=id、
 * docName=title；新数据缺省 docKey=新 uuid（新建篇）。
 */
function normalizeDocMeta(
  existing: StageDocument[],
  input: { docType?: string; docKey?: string; docName?: string; title: string; id: string },
): { docType: string; docKey: string; docName: string } {
  const docType = input.docType?.trim() || 'default';
  // 未传 docKey = 新建篇（新 uuid）；传了 = 追加版本（校验该篇在本阶段已存在？宽松：无则当新建）
  const docKey = input.docKey?.trim() || uuid();
  // docName：上传=文件名（前端回填）；粘贴=自定义标题；仍缺省回退 title（旧客户端兼容）
  const docName = input.docName?.trim() || input.title.trim() || docKey;
  void existing;
  return { docType, docKey, docName };
}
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
        docType?: unknown;
        docKey?: unknown;
        docName?: unknown;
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
      // 文档类型（docType）：缺省 'default'（旧客户端 / 无模板配置回退）。
      const docType = optionalString(body.docType) ?? 'default';
      // 篇（docKey）：传了 = 向既有篇追加新版本；缺省 = 新建篇（新 uuid，version 从 v1 起）。
      const docKey = optionalString(body.docKey) ?? uuid();
      // docName：上传=原文件名（前端回填）；粘贴=自定义标题；回退 title
      const docName = optionalString(body.docName) ?? title;
      // version 按 篇（同 docType + docKey）递增：先取该阶段历史再算下一号
      const existing = await org.stageDocuments.listByStage(requirementId, stageId);
      const id = uuid();
      const version = nextVersion(
        existing.filter((d) => (d.docType ?? 'default') === docType),
        docKey,
      );
      const doc: StageDocument = {
        id,
        requirementId,
        stageId,
        title: docName, // title 与 docName 同存，兼容引擎/旧读侧
        content,
        contentType,
        uploadedBy,
        uploadedAt: now(),
        version,
        docType,
        docKey,
        docName,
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
