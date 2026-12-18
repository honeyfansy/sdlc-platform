/**
 * @dlc/api — 团队可写追加检查项路由（ADR-014 D3-3）。
 *
 * 数据源 = TeamCheckService（内存 Map；保存即注册 hook `team:*` 到 InMemoryHookRuntime）。
 * 在 StageConfig.postHooks / prevHooks 里引用该 id 即启用；finding 采纳由 gateMode 决定
 * （audit-only 只记 flag，其余档位按阻断采纳）。
 *
 * 路由清单：
 *   GET    /api/v1/team-checks        → 列表
 *   POST   /api/v1/team-checks        → 新增/更新（UPSERT；校验失败 400）
 *   DELETE /api/v1/team-checks/:id    → 删除并注销 hook（不存在 → 404）
 */
import type { FastifyInstance } from 'fastify';
import type { TeamCheckService } from './team-checks.js';
import { ApiResourceNotFoundError } from './app.js';

export interface TeamCheckRoutesDeps {
  teamChecks: TeamCheckService;
}

export function registerTeamCheckRoutes(app: FastifyInstance, deps: TeamCheckRoutesDeps): void {
  const { teamChecks } = deps;

  app.get('/api/v1/team-checks', async () => teamChecks.list());

  app.post('/api/v1/team-checks', { preHandler: app.requireAuth }, async (request) =>
    teamChecks.save(request.body),
  );

  app.delete<{ Params: { id: string } }>(
    '/api/v1/team-checks/:id',
    { preHandler: app.requireAuth },
    async (request) => {
      const removed = teamChecks.remove(request.params.id);
      if (!removed) throw new ApiResourceNotFoundError(`团队检查项不存在: ${request.params.id}`);
      return { ok: true, id: request.params.id };
    },
  );
}