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
 *                                          id/name/stageId/version/content 必填字符串；
 *                                          scope 可选 platform|team，缺省 team）
 *   POST /api/v1/prompts/:id/fork       → promptLibrary.fork(id, body)（ADR-014 D2：
 *                                          平台基线复制成 team 版本，记录 forkedFrom；不覆盖已有模板）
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
      scope?: unknown;
    };
    const id = requireString(body.id, 'id');
    const name = requireString(body.name, 'name');
    const stageId = requireString(body.stageId, 'stageId');
    const version = requireString(body.version, 'version');
    const content = requireString(body.content, 'content');
    if (body.scope !== undefined && body.scope !== 'platform' && body.scope !== 'team') {
      throw Object.assign(new Error("scope 只能是 'platform' 或 'team'"), { statusCode: 400 });
    }

    // UPSERT：存在则沿用 createdAt 与归属，刷新 updatedAt；tags 可选（字符串数组）。
    const existing = await promptLibrary.get(id);
    const template: PromptTemplate = {
      id,
      name,
      stageId,
      version,
      content,
      ...(Array.isArray(body.tags) ? { tags: body.tags.map(String) } : {}),
      scope: (body.scope as 'platform' | 'team' | undefined) ?? existing?.scope ?? 'team',
      ...(existing?.forkedFrom !== undefined ? { forkedFrom: existing.forkedFrom } : {}),
      createdAt: existing?.createdAt ?? now(),
      updatedAt: now(),
    };
    await promptLibrary.save(template);
    return template;
  });

  // ADR-014 D2：从平台基线 fork 成 team 版本（团队选基线的唯一正确姿势）
  app.post<{ Params: { id: string } }>(
    '/api/v1/prompts/:id/fork',
    { preHandler: app.requireAuth },
    async (request) => {
      const body = (request.body ?? {}) as { id?: unknown; name?: unknown };
      const id = requireString(body.id, 'id');
      try {
        return await promptLibrary.fork(request.params.id, {
          id,
          ...(typeof body.name === 'string' && body.name.trim() !== '' ? { name: body.name.trim() } : {}),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // 来源不存在 → 404；目标 id 冲突/自我复制 → 409（两者都不该被前端当成 500 重试）
        const statusCode = message.includes('来源模板不存在') ? 404 : 409;
        throw Object.assign(new Error(message), { statusCode });
      }
    },
  );
}
