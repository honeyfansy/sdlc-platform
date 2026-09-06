/**
 * Agent Profile 配置路由（段 A 后端）：目录 CRUD + 默认链 + 解析预览。
 *
 * - GET  /api/v1/agent-profiles                  → 目录列表
 * - POST /api/v1/agent-profiles                  → 新增/更新 profile（{profileId, agentId, modelId}）
 * - GET  /api/v1/agent-profile/defaults          → {globalDefaultProfileId, teamDefaults, requirementStage}
 * - PUT  /api/v1/agent-profile/defaults/global   → 设全局默认
 * - PUT  /api/v1/agent-profile/defaults/team/:teamId → 设团队默认
 * - PUT  /api/v1/agent-profile/requirement-stage/:projectId/:stageId → 设需求×阶段 profile
 * - GET  /api/v1/agent-profile/resolve?projectId&stageId → 单值链解析结果（含团队反查）
 */
import type { FastifyInstance } from 'fastify';
import { resolveAgentProfile } from '@dlc/orc-flow';
import type { OrgRepository } from '@dlc/org';
import type { InMemoryAgentProfileStore } from './agent-profile-store.js';

export interface AgentProfileRoutesDeps {
  agentProfileStore: InMemoryAgentProfileStore;
  org: OrgRepository;
}

export function registerAgentProfileRoutes(app: FastifyInstance, deps: AgentProfileRoutesDeps): void {
  app.get('/api/v1/agent-profiles', async () => deps.agentProfileStore.listProfiles());

  app.post<{ Body: { profileId: string; agentId: string; modelId: string } }>(
    '/api/v1/agent-profiles',
    { preHandler: app.requireAuth },
    async (request) => {
      const { profileId, agentId, modelId } = request.body;
      deps.agentProfileStore.upsertProfile(profileId, agentId, modelId);
      return { ok: true, profileId };
    },
  );

  app.get('/api/v1/agent-profile/defaults', async () => ({
    globalDefaultProfileId: deps.agentProfileStore.globalDefaultProfileId,
    teamDefaults: deps.agentProfileStore.teamDefaultsRecord(),
    requirementStage: deps.agentProfileStore.requirementStageRecord(),
  }));

  app.put<{ Body: { profileId: string } }>(
    '/api/v1/agent-profile/defaults/global',
    { preHandler: app.requireAuth },
    async (request) => {
      deps.agentProfileStore.setGlobalDefault(request.body.profileId);
      return { ok: true };
    },
  );

  app.put<{ Params: { teamId: string }; Body: { profileId: string } }>(
    '/api/v1/agent-profile/defaults/team/:teamId',
    { preHandler: app.requireAuth },
    async (request) => {
      deps.agentProfileStore.setTeamDefault(request.params.teamId, request.body.profileId);
      return { ok: true };
    },
  );

  app.put<{ Params: { projectId: string; stageId: string }; Body: { profileId: string } }>(
    '/api/v1/agent-profile/requirement-stage/:projectId/:stageId',
    { preHandler: app.requireAuth },
    async (request) => {
      deps.agentProfileStore.setRequirementStage(
        request.params.projectId,
        request.params.stageId,
        request.body.profileId,
      );
      return { ok: true };
    },
  );

  app.get<{ Querystring: { projectId?: string; stageId?: string } }>(
    '/api/v1/agent-profile/resolve',
    async (request) => {
      const { projectId, stageId } = request.query;
      if (projectId === undefined || stageId === undefined) return null;
      try {
        const req = await deps.org.requirements.getByProjectId(projectId);
        const chain = deps.agentProfileStore.getChain(projectId, stageId, req?.teamId);
        return resolveAgentProfile(chain, deps.agentProfileStore.catalogRecord());
      } catch {
        return null;
      }
    },
  );
}
