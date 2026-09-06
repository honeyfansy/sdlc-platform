/**
 * @dlc/api — 知识库路由（G-01 知识库 + G-21 知识导入，WBS 3.3 / 5.1.1）。
 *
 * 数据源 = @dlc/knowledge-base 的 KnowledgeLibrary 仓储（MVP InMemory，重启不持久；
 * Postgres 持久化在集成阶段按 @dlc/org 的 postgres 模式接入，见该包文件头 TODO）。
 *
 * 路由清单：
 *   GET  /api/v1/knowledge                  → knowledgeLibrary.list()（支持 ?space= ?type=）
 *   GET  /api/v1/knowledge/search?q=        → knowledgeLibrary.search(q)（MVP 关键词检索，不接 embedding）
 *   POST /api/v1/knowledge                  → knowledgeLibrary.save(body)（整合内容 UPSERT）
 *   POST /api/v1/knowledge/write-back       → knowledgeLibrary.writeBack(body)（AI 写回三语义：
 *                                              add 新增 / update 覆盖 / merge 合并；永不物理删除）
 *   GET  /api/v1/knowledge/import-queue     → knowledgeLibrary.importQueue()（原始记录，只读）
 *   POST /api/v1/knowledge/import           → knowledgeLibrary.submitImport(body.items)（返回入队 id）
 *   POST /api/v1/knowledge/import/approve   → knowledgeLibrary.approveImport(body.ids)（人工 Gate 批准入库，
 *                                              入库前清洗去「项目特定信息」）
 *   GET  /api/v1/knowledge/import/sample-audit → knowledgeLibrary.sampleAudit()（10% 抽检清单，按 id 哈希确定性取样）
 *   POST /api/v1/knowledge/archive             → F1 doc 归档桥接：接受 doc 阶段归档清单
 *                                              （archive/ 文件列表），逐条写入知识库条目
 *                                              （save UPSERT：同 path 幂等覆盖，重跑归档不重复入库）
 *
 * 错误映射：body 校验失败 → 400（与 org-routes.requireString 同款）；update 目标条目不存在 → 404
 * （ApiResourceNotFoundError，经 app.ts 统一错误映射）。
 */
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type {
  KnowledgeEntry,
  KnowledgeImportItem,
  KnowledgeLibrary,
  KnowledgeWriteBack,
} from '@dlc/knowledge-base';
// 运行时 live binding：仅请求处理器内引用（模块求值期不读取），与 app.ts 的循环导入安全。
import { ApiResourceNotFoundError } from './app.js';

export interface KnowledgeRoutesDeps {
  knowledgeLibrary: KnowledgeLibrary;
}

/** 请求体最小字段断言，避免 undefined 穿透（与 org-routes.requireString 同款）。 */
function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw Object.assign(new Error(`${field} 必填`), { statusCode: 400 });
  }
  return value.trim();
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function optionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map(String);
}

/** 注册知识库路由（在 buildApp 内调用，见 app.ts）。 */
export function registerKnowledgeRoutes(app: FastifyInstance, deps: KnowledgeRoutesDeps): void {
  const { knowledgeLibrary } = deps;

  // =========================================================================
  // 知识条目（整合内容 = 唯一检索入口）
  // =========================================================================

  app.get<{ Querystring: { space?: string; type?: string; page?: string; pageSize?: string } }>(
    '/api/v1/knowledge',
    async (request) => {
      const page = Math.max(1, Number.parseInt(request.query.page ?? '1', 10) || 1);
      const pageSize = Math.min(100, Math.max(1, Number.parseInt(request.query.pageSize ?? '20', 10) || 20));
      const filter = {
        ...(request.query.space !== undefined ? { space: request.query.space } : {}),
        ...(request.query.type !== undefined ? { type: request.query.type } : {}),
      };
      const [items, total] = await Promise.all([
        knowledgeLibrary.list({ ...filter, limit: pageSize, offset: (page - 1) * pageSize }),
        knowledgeLibrary.count(filter),
      ]);
      return { items, total, page, pageSize };
    },
  );

  app.get<{ Querystring: { q?: string } }>('/api/v1/knowledge/search', async (request) => {
    const q = request.query.q;
    if (q === undefined || q.trim() === '') {
      throw Object.assign(new Error('q 必填'), { statusCode: 400 });
    }
    return knowledgeLibrary.search(q);
  });

  app.post('/api/v1/knowledge', { preHandler: app.requireAuth }, async (request) => {
    const body = (request.body ?? {}) as {
      id?: unknown;
      title?: unknown;
      content?: unknown;
      type?: unknown;
      space?: unknown;
      tags?: unknown;
      sourceRef?: unknown;
      confidence?: unknown;
      scope?: unknown;
      expiresAt?: unknown;
    };
    const id = requireString(body.id, 'id');
    const title = requireString(body.title, 'title');
    const content = requireString(body.content, 'content');
    const type = requireString(body.type, 'type');
    const space = requireString(body.space, 'space');
    const sourceRef = requireString(body.sourceRef, 'sourceRef');

    const existing = await knowledgeLibrary.get(id);
    const entry: KnowledgeEntry = {
      id,
      title,
      content,
      type,
      space,
      tags: optionalStringArray(body.tags) ?? [],
      sourceRef,
      confidence: typeof body.confidence === 'number' ? body.confidence : 0.5,
      ...(optionalString(body.scope) !== undefined ? { scope: optionalString(body.scope) } : {}),
      ...(optionalString(body.expiresAt) !== undefined
        ? { expiresAt: optionalString(body.expiresAt) }
        : {}),
      createdAt: existing?.createdAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    return knowledgeLibrary.save(entry);
  });

  // =========================================================================
  // AI 写回（三语义：add 新增 / update 覆盖 / merge 合并；永不物理删除）
  // =========================================================================

  app.post('/api/v1/knowledge/write-back', { preHandler: app.requireAuth }, async (request) => {
    const body = (request.body ?? {}) as {
      entryId?: unknown;
      action?: unknown;
      title?: unknown;
      content?: unknown;
      space?: unknown;
      sourceRef?: unknown;
      type?: unknown;
      tags?: unknown;
      confidence?: unknown;
      scope?: unknown;
      expiresAt?: unknown;
    };
    const action = body.action;
    if (action !== 'add' && action !== 'update' && action !== 'merge') {
      throw Object.assign(new Error('action 必须是 add / update / merge'), { statusCode: 400 });
    }
    const title = requireString(body.title, 'title');
    const content = requireString(body.content, 'content');
    const space = requireString(body.space, 'space');
    const sourceRef = requireString(body.sourceRef, 'sourceRef');
    const entryId = optionalString(body.entryId);

    // update 目标必须存在（404 走 ApiResourceNotFoundError）；merge 缺省按 title+space 定位
    if (action === 'update') {
      if (entryId === undefined) {
        throw Object.assign(new Error('update 需要 entryId'), { statusCode: 400 });
      }
      if ((await knowledgeLibrary.get(entryId)) === undefined) {
        throw new ApiResourceNotFoundError(`知识条目不存在: ${entryId}`);
      }
    }

    const writeBack: KnowledgeWriteBack = {
      ...(entryId !== undefined ? { entryId } : {}),
      action,
      title,
      content,
      space,
      sourceRef,
      ...(optionalString(body.type) !== undefined ? { type: optionalString(body.type) } : {}),
      ...(optionalStringArray(body.tags) !== undefined ? { tags: optionalStringArray(body.tags) } : {}),
      ...(typeof body.confidence === 'number' ? { confidence: body.confidence } : {}),
      ...(optionalString(body.scope) !== undefined ? { scope: optionalString(body.scope) } : {}),
      ...(optionalString(body.expiresAt) !== undefined
        ? { expiresAt: optionalString(body.expiresAt) }
        : {}),
    };
    return knowledgeLibrary.writeBack(writeBack);
  });

  // =========================================================================
  // G-21 知识导入（原始记录只读 → 清洗 → 人工 Gate 批准 → 入库；10% 抽检）
  // =========================================================================

  app.get('/api/v1/knowledge/import-queue', async () => knowledgeLibrary.importQueue());

  app.post('/api/v1/knowledge/import', { preHandler: app.requireAuth }, async (request) => {
    const body = (request.body ?? {}) as { items?: unknown };
    if (!Array.isArray(body.items) || body.items.length === 0) {
      throw Object.assign(new Error('items 必填（至少一项）'), { statusCode: 400 });
    }
    const items: KnowledgeImportItem[] = body.items.map((raw, i) => {
      const item = (raw ?? {}) as {
        id?: unknown;
        title?: unknown;
        content?: unknown;
        space?: unknown;
        source?: unknown;
        confidence?: unknown;
        type?: unknown;
        tags?: unknown;
      };
      return {
        id: requireString(item.id, `items[${i}].id`),
        title: requireString(item.title, `items[${i}].title`),
        content: requireString(item.content, `items[${i}].content`),
        space: requireString(item.space, `items[${i}].space`),
        source: requireString(item.source, `items[${i}].source`),
        confidence: typeof item.confidence === 'number' ? item.confidence : 0.5,
        ...(optionalString(item.type) !== undefined ? { type: optionalString(item.type) } : {}),
        ...(optionalStringArray(item.tags) !== undefined ? { tags: optionalStringArray(item.tags) } : {}),
      };
    });
    return knowledgeLibrary.submitImport(items);
  });

  app.post('/api/v1/knowledge/import/approve', { preHandler: app.requireAuth }, async (request) => {
    const body = (request.body ?? {}) as { ids?: unknown };
    const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
    if (ids.length === 0) {
      throw Object.assign(new Error('ids 必填（至少一项）'), { statusCode: 400 });
    }
    return knowledgeLibrary.approveImport(ids);
  });

  app.get('/api/v1/knowledge/import/sample-audit', async () => knowledgeLibrary.sampleAudit());

  // =========================================================================
  // F1 doc 归档桥接：doc 阶段归档产物 → 知识库条目（复用知识库路由）
  // =========================================================================

  app.post('/api/v1/knowledge/archive', { preHandler: app.requireAuth }, async (request) => {
    const body = (request.body ?? {}) as {
      space?: unknown;
      projectId?: unknown;
      stageId?: unknown;
      source?: unknown;
      files?: unknown;
    };
    const space = requireString(body.space, 'space');
    const files = Array.isArray(body.files) ? body.files : [];
    if (files.length === 0) {
      throw Object.assign(new Error('files 必填（archive/ 文件列表，至少一项）'), { statusCode: 400 });
    }
    const projectId = optionalString(body.projectId);
    const stageId = optionalString(body.stageId);
    const source = optionalString(body.source) ?? 'doc-archive';
    const entries: KnowledgeEntry[] = [];
    for (const [i, raw] of files.entries()) {
      const file = (raw ?? {}) as { path?: unknown; title?: unknown; content?: unknown };
      const path = requireString(file.path, `files[${i}].path`);
      const content = requireString(file.content, `files[${i}].content`);
      const title = optionalString(file.title) ?? path;
      // 幂等键：doc-archive:{space}:{path 哈希} → 同文件重跑归档 UPSERT 覆盖（updatedAt 刷新），不重复入库
      entries.push(
        await knowledgeLibrary.save({
          id: `doc-archive:${space}:${sha256(path).slice(0, 12)}`,
          title,
          content,
          type: 'doc-archive',
          space,
          tags: [
            'doc-archive',
            ...(projectId !== undefined ? [`project:${projectId}`] : []),
            ...(stageId !== undefined ? [stageId] : []),
          ],
          sourceRef: `${source}/${path}`,
          confidence: 0.9,
          ...(projectId !== undefined ? { scope: 'project' } : {}),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      );
    }
    return {
      archived: entries.length,
      space,
      ...(projectId !== undefined ? { projectId } : {}),
      ...(stageId !== undefined ? { stageId } : {}),
      entries,
    };
  });
}

/** sha256 hex（归档条目幂等 id 用；与 helpers.ts 同口径）。 */
function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}
