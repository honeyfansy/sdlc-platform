/**
 * @dlc/api — 知识库路由（G-01 知识库 + G-21 知识导入，WBS 3.3 / 5.1.1）。
 *
 * 数据源 = @dlc/knowledge-base 的 KnowledgeLibrary 仓储（组合根 assemble/compose 注入：
 * InMemory / Postgres / Http 或 RoutingKnowledgeLibrary 多实现，本文件只面向接口转发）。
 *
 * 按 space 分流（RoutingKnowledgeLibrary，见 @dlc/knowledge-base routing-knowledge-library.ts）：
 *  不同 team（space）走不同实现（如机票 space→http、酒店 space→Postgres）。强制显式 space 仅
 *  在**启用分流**时生效（判别 = asScopedKnowledgeLibrary 命中，即注入的是 RoutingKnowledgeLibrary）：
 *  list/search 的 ?space= 必填（缺失 → 400），不做跨实现合并、不静默查默认。默认**单库部署**
 *  （InMemory / Postgres / 单 Http，未注入 Routing）space 可选、向后兼容 —— 不带 ?space= 照常
 *  list/search（单库无跨实现路由歧义）。
 *  get(id) 接口无 space 参数 —— 带 space 上下文的调用（save 幂等读 / write-back update 校验）
 *  走 scoped 适配：knowledgeLibrary 具备 getInSpace/searchInSpace（Routing 层 class 独有能力，
 *  鸭子类型判别，非接口成员）时按显式 space 定位，否则退回接口方法（单库实现内可含多 space）。
 *  import 三路由（importQueue / approveImport / sampleAudit）同 get/search：接口无 space，多路由下
 *  无法定位目标库 → 双模式判别后走 scoped 窄能力（importQueueInSpace / approveImportInSpace /
 *  sampleAuditInSpace，Routing 实例必有全部五个 scoped 方法）；单库退回原接口调用（space 可选忽略）。
 *
 * 路由清单：
 *   GET  /api/v1/knowledge                  → knowledgeLibrary.list({space,...})（?type= 可选；?space=：
 *                                              分流模式必填（缺失 400）/ 单库可选缺省全库）
 *   GET  /api/v1/knowledge/search?q=&space= → ?q= 必填；?space=：分流模式必填（Routing → searchInSpace），
 *                                              单库可选（直接 search(q)，缺省可搜）
 *   POST /api/v1/knowledge                  → knowledgeLibrary.save(body)（整合内容 UPSERT）
 *   POST /api/v1/knowledge/write-back       → knowledgeLibrary.writeBack(body)（AI 写回三语义：
 *                                              add 新增 / update 覆盖 / merge 合并；永不物理删除）
 *   GET  /api/v1/knowledge/import-queue     → knowledgeLibrary.importQueue()（原始记录，只读；?space=：
 *                                              分流模式必填（Routing → importQueueInSpace）/ 单库可选忽略）
 *   POST /api/v1/knowledge/import           → knowledgeLibrary.submitImport(body.items)（返回入队 id）
 *   POST /api/v1/knowledge/import/approve   → body.space 可选；分流模式必填（Routing → approveImportInSpace
 *                                              （人工 Gate 批准入库，入库前清洗去「项目特定信息」）），
 *                                              单库忽略 space 走 approveImport(body.ids)
 *   GET  /api/v1/knowledge/import/sample-audit → knowledgeLibrary.sampleAudit()（10% 抽检清单，按 id 哈希
 *                                              确定性取样；?space=：分流模式必填（Routing → sampleAuditInSpace）/
 *                                              单库可选忽略）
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
  RetrievalProvider,
} from '@dlc/knowledge-base';
// 运行时 live binding：仅请求处理器内引用（模块求值期不读取），与 app.ts 的循环导入安全。
import { ApiResourceNotFoundError } from './app.js';

export interface KnowledgeRoutesDeps {
  knowledgeLibrary: KnowledgeLibrary;
  /**
   * 知识库读平面（ADR-013 D1/D3）：可选。提供时暴露 `GET /api/v1/knowledge/capabilities`，
   * 让前端/运维在接入外部 provider 前先看到能力矩阵，而不是运行期撞 `KnowledgeProtocolError`。
   */
  retrievalProvider?: RetrievalProvider;
}

/**
 * 「带显式 space 的窄能力」判别：RoutingKnowledgeLibrary 暴露 getInSpace / searchInSpace
 * 两个 class 独有方法（**非 KnowledgeLibrary 接口成员**，接口签名未改动）。api 层用
 * **鸭子类型（结构判别）**而非 instanceof —— 理由：
 *  - 不 import 具体 class，api 保持面向接口（组合根依赖倒置，KnowledgeRoutesDeps 只依赖
 *    KnowledgeLibrary 抽象，未来换成同样提供 scoped 能力的实现无需改判别处）；
 *  - 能力判别基于「方法存在且可用」，比 class 血缘更贴合装饰器/代理形态。
 * 判别失败（普通单库实现）→ 退回接口方法（search(q)/get(id)/importQueue()/approveImport(ids)/
 * sampleAudit()，其内部可自然覆盖全部 space）。
 *
 * 注意（为什么判别仍只查两个方法）：getInSpace / searchInSpace 是 Routing 实例的**标志能力**，
 * 只有 RoutingKnowledgeLibrary 会同时具备这 5 个 scoped 窄能力（importQueueInSpace /
 * approveImportInSpace / sampleAuditInSpace 与其同时引入）。判别保持只查两个标志方法——
 * 结构性上更宽松（不要求新方法「存在」也能通过判别），而实际命中判别的 Routing 实例必然
 * 实现全部 5 个方法，因此下方直接调用 scoped.importQueueInSpace 等是安全的。
 */
interface ScopedKnowledgeLibrary extends KnowledgeLibrary {
  getInSpace(space: string, id: string): Promise<KnowledgeEntry | undefined>;
  searchInSpace(space: string, query: string): Promise<KnowledgeEntry[]>;
  importQueueInSpace(space: string): Promise<KnowledgeImportItem[]>;
  approveImportInSpace(space: string, ids: string[]): Promise<KnowledgeEntry[]>;
  sampleAuditInSpace(space: string, rate?: number): Promise<KnowledgeImportItem[]>;
}

/** Routing 实例（同时具备两个 scoped 方法）→ ScopedKnowledgeLibrary；否则 undefined。 */
function asScopedKnowledgeLibrary(lib: KnowledgeLibrary): ScopedKnowledgeLibrary | undefined {
  const scoped = lib as Partial<ScopedKnowledgeLibrary>;
  if (typeof scoped.getInSpace === 'function' && typeof scoped.searchInSpace === 'function') {
    return scoped as ScopedKnowledgeLibrary;
  }
  return undefined;
}

/** 显式 space 的 get（save 幂等读 / write-back update 存在性校验用）：scoped → getInSpace，否则接口 get。 */
async function scopedGet(
  lib: KnowledgeLibrary,
  space: string,
  id: string,
): Promise<KnowledgeEntry | undefined> {
  const scoped = asScopedKnowledgeLibrary(lib);
  return scoped !== undefined ? scoped.getInSpace(space, id) : lib.get(id);
}

/** 显式 space 的 search（强制 space 路由的检索用）：scoped → searchInSpace，否则接口 search。 */
async function scopedSearch(
  lib: KnowledgeLibrary,
  space: string,
  query: string,
): Promise<KnowledgeEntry[]> {
  const scoped = asScopedKnowledgeLibrary(lib);
  return scoped !== undefined ? scoped.searchInSpace(space, query) : lib.search(query);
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
  const { knowledgeLibrary, retrievalProvider } = deps;

  // =========================================================================
  // 能力协商（ADR-013 D3）：provider 自述 keyword/semantic/writeback/approval…
  // 用途：接入外部知识中间件前先看能力矩阵；缺 semantic 时调用方自动降级关键词，
  // 缺 approval 时审批由平台 Gate 承担（D6），都不靠运行期抛错试错。
  // =========================================================================
  if (retrievalProvider !== undefined) {
    const provider = retrievalProvider;
    app.get('/api/v1/knowledge/capabilities', async () => {
      const capabilities = await provider.capabilities();
      return { provider: provider.name, capabilities };
    });
  }

  // =========================================================================
  // 知识条目（整合内容 = 唯一检索入口）
  // =========================================================================

  app.get<{ Querystring: { space?: string; type?: string; page?: string; pageSize?: string } }>(
    '/api/v1/knowledge',
    async (request) => {
      // 判别一次（避免重复 asScoped）：按 space 分流（RoutingKnowledgeLibrary）→ list 无 space
      // 无法定位目标实现，?space= 必填（缺失 → 400）；单库部署 → space 可选，缺省不填（向后兼容）。
      const scoped = asScopedKnowledgeLibrary(knowledgeLibrary);
      let spacePart: { space: string } | undefined;
      if (scoped !== undefined) {
        // 分流模式：强制显式 space（跨实现合并 / 静默查默认均不允许）
        spacePart = { space: requireString(request.query.space, 'space') };
      } else if (request.query.space !== undefined) {
        // 单库模式：传了 space 透传过滤（单库内按 space 过滤），缺省不填 = 全库列表
        spacePart = { space: request.query.space };
      }
      const page = Math.max(1, Number.parseInt(request.query.page ?? '1', 10) || 1);
      const pageSize = Math.min(100, Math.max(1, Number.parseInt(request.query.pageSize ?? '20', 10) || 20));
      const filter = {
        ...(spacePart !== undefined ? spacePart : {}),
        ...(request.query.type !== undefined ? { type: request.query.type } : {}),
      };
      const [items, total] = await Promise.all([
        knowledgeLibrary.list({ ...filter, limit: pageSize, offset: (page - 1) * pageSize }),
        knowledgeLibrary.count(filter),
      ]);
      return { items, total, page, pageSize };
    },
  );

  app.get<{ Querystring: { q?: string; space?: string } }>(
    '/api/v1/knowledge/search',
    async (request) => {
      const q = requireString(request.query.q, 'q');
      // 判别一次：单库部署 → space 可选（单库无跨实现路由歧义），直接接口 search(q)，
      // 不传 ?space= 照常可搜（向后兼容）；按 space 分流 → ?space= 必填（缺失 → 400），
      // Routing 实例走 scopedSearch（searchInSpace：resolve(space) 后转发）。
      const scoped = asScopedKnowledgeLibrary(knowledgeLibrary);
      if (scoped === undefined) {
        return knowledgeLibrary.search(q);
      }
      const space = requireString(request.query.space, 'space');
      return scopedSearch(knowledgeLibrary, space, q);
    },
  );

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

    // UPSERT 幂等读：body 带显式 space —— Routing 实例下 get(id) 无 space 无法定位，
    // 走 scopedGet（getInSpace(space, id)）读既有 createdAt；普通实现退回接口 get(id)。
    const existing = await scopedGet(knowledgeLibrary, space, id);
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

    // update 目标必须存在（404 走 ApiResourceNotFoundError）；merge 缺省按 title+space 定位。
    // 存在性校验走 scopedGet（body.space 显式；Routing 实例下 get(entryId) 无 space 无法定位）。
    if (action === 'update') {
      if (entryId === undefined) {
        throw Object.assign(new Error('update 需要 entryId'), { statusCode: 400 });
      }
      if ((await scopedGet(knowledgeLibrary, space, entryId)) === undefined) {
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

  // import 三路由与 get/search 同规则：接口方法（importQueue/approveImport/sampleAudit）无 space，
  // 分流模式（Routing 注入）下无法定位目标库 → 判别后走 scoped 窄能力并强制 ?space=/body.space
  // 必填（缺失 400）；单库模式退回原接口调用（space 可选忽略，向后兼容）。

  app.get<{ Querystring: { space?: string } }>(
    '/api/v1/knowledge/import-queue',
    async (request) => {
      const scoped = asScopedKnowledgeLibrary(knowledgeLibrary);
      if (scoped === undefined) {
        // 单库模式：原 importQueue()（无跨实现路由歧义，space 忽略）
        return knowledgeLibrary.importQueue();
      }
      // 分流模式：强制显式 space，Routing 实例走 scoped 窄能力（resolve(space) 后转发）
      const space = requireString(request.query.space, 'space');
      return scoped.importQueueInSpace(space);
    },
  );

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
    const body = (request.body ?? {}) as { ids?: unknown; space?: unknown };
    const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
    if (ids.length === 0) {
      throw Object.assign(new Error('ids 必填（至少一项）'), { statusCode: 400 });
    }
    // 分流模式：body.space 必填（Routing approveImport(ids) 无 space 无法定位 → 400），
    // 走 scoped 窄能力按显式 space 批准；单库模式退回原 approveImport(ids)（space 忽略）。
    // ids 校验保持上述逻辑不变（两种模式一致）。
    const scoped = asScopedKnowledgeLibrary(knowledgeLibrary);
    if (scoped === undefined) {
      return knowledgeLibrary.approveImport(ids);
    }
    const space = requireString(body.space, 'space');
    return scoped.approveImportInSpace(space, ids);
  });

  // 抽检默认 10%（按 id 哈希确定性取样）；rate 目前不对外开放 query（与单库原路由一致），
  // 分流/单库均调用时不传 rate（rate? 缺省由实现决定）。
  app.get<{ Querystring: { space?: string } }>(
    '/api/v1/knowledge/import/sample-audit',
    async (request) => {
      const scoped = asScopedKnowledgeLibrary(knowledgeLibrary);
      if (scoped === undefined) {
        // 单库模式：原 sampleAudit()（无跨实现路由歧义，space 忽略）
        return knowledgeLibrary.sampleAudit();
      }
      // 分流模式：强制显式 space，Routing 实例走 scoped 窄能力（resolve(space) 后转发）
      const space = requireString(request.query.space, 'space');
      return scoped.sampleAuditInSpace(space);
    },
  );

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
