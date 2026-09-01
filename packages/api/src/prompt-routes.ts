/**
 * @dlc/api — prompt 模板库路由（G-20 模板库 UI 的后端接线，WBS 3.6 / 5.4）。
 *
 * 数据源 = @dlc/prompt-library 的 PromptLibrary 仓储（MVP InMemory，重启不持久）。
 * 与 StageConfig.promptRef 衔接：模板 id 即 promptRef 指向的引用目标，GET by-id 供
 * 配置侧校验引用存在（F-1003 提示词就近覆盖的引用面）。
 *
 * 路由清单：
 *   GET  /api/v1/prompts                → promptLibrary.list()（全量模板）
 *   GET  /api/v1/prompts/by-stage/:stageId → promptLibrary.listByStage(stageId)
 *   GET  /api/v1/prompts/:id            → promptLibrary.get(id)（不存在 → 404）
 *   POST /api/v1/prompts                → promptLibrary.save(body)（UPSERT；
 *                                          id/name/stageId/version/content 必填字符串）
 */
import type { FastifyInstance } from 'fastify';
import type { PromptLibrary, PromptTemplate } from '@dlc/prompt-library';
// 运行时 live binding：仅请求处理器内引用（模块求值期不读取），与 app.ts 的循环导入安全。
import { ApiResourceNotFoundError } from './app.js';

export interface PromptRoutesDeps {
  promptLibrary: PromptLibrary;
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

/** 注册 prompt 模板库路由（在 buildApp 内调用，见 app.ts）。 */
export function registerPromptRoutes(app: FastifyInstance, deps: PromptRoutesDeps): void {
  const { promptLibrary } = deps;

  app.get('/api/v1/prompts', async () => promptLibrary.list());

  // 静态段 by-stage 先于 /:id 注册（find-my-way 静态优先，双保险避免被参数路由抢占）。
  app.get<{ Params: { stageId: string } }>('/api/v1/prompts/by-stage/:stageId', async (request) =>
    promptLibrary.listByStage(request.params.stageId),
  );

  app.get<{ Params: { id: string } }>('/api/v1/prompts/:id', async (request) => {
    const t = await promptLibrary.get(request.params.id);
    if (t === undefined) {
      throw new ApiResourceNotFoundError(`prompt 模板不存在: ${request.params.id}`);
    }
    return t;
  });

  app.post('/api/v1/prompts', { preHandler: app.requireAuth }, async (request) => {
    const body = (request.body ?? {}) as {
      id?: unknown;
      name?: unknown;
      stageId?: unknown;
      version?: unknown;
      content?: unknown;
      tags?: unknown;
    };
    const id = requireString(body.id, 'id');
    const name = requireString(body.name, 'name');
    const stageId = requireString(body.stageId, 'stageId');
    const version = requireString(body.version, 'version');
    const content = requireString(body.content, 'content');

    // UPSERT：存在则沿用 createdAt，刷新 updatedAt；tags 可选（字符串数组）。
    const existing = await promptLibrary.get(id);
    const template: PromptTemplate = {
      id,
      name,
      stageId,
      version,
      content,
      ...(Array.isArray(body.tags) ? { tags: body.tags.map(String) } : {}),
      createdAt: existing?.createdAt ?? now(),
      updatedAt: now(),
    };
    await promptLibrary.save(template);
    return template;
  });
}
