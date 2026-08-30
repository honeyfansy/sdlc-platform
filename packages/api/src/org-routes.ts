/**
 * @dlc/api — 组织与需求管理路由（认证 / 团队 / 成员 / 需求 / 阶段分配 / 用户）。
 *
 * MVP 认证：本地登录兜底（按姓名登录/注册，返回用户），钉钉接入前用 X-User-Id header 作伪会话；
 * 用户表已预留钉钉字段（dingtalkUnionId/UserId），后续切钉钉登录只改认证路由、不动数据模型。
 */
import type { FastifyInstance } from 'fastify';
import type { OrgRepository, Requirement, StageAssignment, Team } from '@dlc/org';
import type { FlowEngineImpl } from '@dlc/orc-flow';

/** 组织域资源不存在（应用层 404，经 app.ts 统一错误映射）。 */
class OrgNotFoundError extends Error {
  readonly statusCode = 404;
  constructor(message: string) {
    super(message);
    this.name = 'OrgNotFoundError';
  }
}

/** 组织域冲突（唯一键重复，如团队 code 已存在、项目 projectId 已存在）。 */
class OrgConflictError extends Error {
  readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = 'OrgConflictError';
  }
}

function uuid(): string {
  return crypto.randomUUID();
}

function now(): string {
  return new Date().toISOString();
}

/** 当前用户 id（MVP 伪会话：读 X-User-Id header；钉钉接入后换 session）。 */
function currentUserId(request: { headers: Record<string, unknown> }): string | undefined {
  const v = request.headers['x-user-id'];
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

/** 请求体最小字段断言，避免 undefined 穿透。 */
function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw Object.assign(new Error(`${field} 必填`), { statusCode: 400 });
  }
  return value.trim();
}

interface StageAssignmentInput {
  stageId: string;
  ownerIds: string[];
  approverIds?: string[];
  reviewRequired?: boolean;
}

interface CreateRequirementBody {
  projectId?: string;
  title: string;
  description?: string;
  teamId: string;
  ownerId: string;
  priority?: string;
  dueDate?: string;
  templateRefId?: string;
  templateRefVersion?: string;
  stageAssignments: StageAssignmentInput[];
}

export interface OrgRoutesDeps {
  org: OrgRepository;
  flowEngine: FlowEngineImpl;
}

/** 注册组织与需求管理路由（在 buildApp 内调用）。 */
export function registerOrgRoutes(app: FastifyInstance, deps: OrgRoutesDeps): void {
  const { org, flowEngine } = deps;

  // =========================================================================
  // 认证（本地登录兜底 + 钉钉-ready）
  // =========================================================================

  app.post('/api/v1/auth/login', async (request) => {
    const body = (request.body ?? {}) as { name?: string };
    const name = requireString(body.name, 'name');
    let user = (await org.users.list()).find((u) => u.authSource === 'local' && u.name === name);
    if (user === undefined) {
      user = { id: uuid(), name, authSource: 'local', status: 'active', createdAt: now(), updatedAt: now() };
      await org.users.save(user);
    }
    return user;
  });

  app.get('/api/v1/auth/me', async (request) => {
    const userId = currentUserId(request as unknown as { headers: Record<string, unknown> });
    if (userId === undefined) throw Object.assign(new Error('未登录'), { statusCode: 401 });
    const user = await org.users.get(userId);
    if (user === undefined) throw new OrgNotFoundError(`用户不存在: ${userId}`);
    return user;
  });

  // =========================================================================
  // 团队
  // =========================================================================

  app.get('/api/v1/teams', async () => org.teams.list());

  app.post('/api/v1/teams', async (request) => {
    const body = (request.body ?? {}) as { code?: string; name?: string; description?: string };
    const code = requireString(body.code, 'code');
    const name = requireString(body.name, 'name');
    if ((await org.teams.getByCode(code)) !== undefined) {
      throw new OrgConflictError(`团队 code 已存在: ${code}`);
    }
    const team: Team = {
      id: uuid(),
      code,
      name,
      ...(body.description?.trim() ? { description: body.description.trim() } : {}),
      createdAt: now(),
      updatedAt: now(),
    };
    await org.teams.save(team);
    return team;
  });

  app.get<{ Params: { id: string } }>('/api/v1/teams/:id/members', async (request) => {
    const team = await org.teams.get(request.params.id);
    if (team === undefined) throw new OrgNotFoundError(`团队不存在: ${request.params.id}`);
    const members = await org.members.listByTeam(team.id);
    const users = await org.users.list();
    return members.map((m) => ({ ...m, user: users.find((u) => u.id === m.userId) }));
  });

  app.put<{ Params: { id: string } }>('/api/v1/teams/:id/members', async (request) => {
    const team = await org.teams.get(request.params.id);
    if (team === undefined) throw new OrgNotFoundError(`团队不存在: ${request.params.id}`);
    const body = (request.body ?? {}) as { userId?: string; role?: 'lead' | 'member' };
    const userId = requireString(body.userId, 'userId');
    const role = body.role === 'lead' ? 'lead' : 'member';
    // 借调/调整角色：同 (teamId,userId) 幂等覆盖 role
    let member = (await org.members.listByTeam(team.id)).find((m) => m.userId === userId);
    if (member === undefined) {
      member = { id: uuid(), teamId: team.id, userId, role, createdAt: now() };
    } else {
      member = { ...member, role };
    }
    await org.members.save(member);
    return member;
  });

  app.delete<{ Params: { id: string; userId: string } }>(
    '/api/v1/teams/:id/members/:userId',
    async (request) => {
      await org.members.remove(request.params.id, request.params.userId);
      return { ok: true };
    },
  );

  // =========================================================================
  // 用户（成员候选：选负责人/审批人）
  // =========================================================================

  app.get<{ Querystring: { teamId?: string } }>('/api/v1/users', async (request) => {
    const all = await org.users.list();
    const teamId = request.query.teamId;
    if (teamId === undefined) return all;
    const members = await org.members.listByTeam(teamId);
    const ids = new Set(members.map((m) => m.userId));
    return all.filter((u) => ids.has(u.id));
  });

  // =========================================================================
  // 需求
  // =========================================================================

  app.get<{ Querystring: { teamId?: string } }>('/api/v1/requirements', async (request) => {
    return org.requirements.list({ teamId: request.query.teamId });
  });

  app.post('/api/v1/requirements', async (request) => {
    const body = (request.body ?? {}) as CreateRequirementBody;
    const title = requireString(body.title, 'title');
    const teamId = requireString(body.teamId, 'teamId');
    const ownerId = requireString(body.ownerId, 'ownerId');

    const id = uuid();
    const projectId = body.projectId?.trim() || id;
    if ((await org.requirements.getByProjectId(projectId)) !== undefined) {
      throw new OrgConflictError(`项目 ID 已存在: ${projectId}`);
    }

    const req: Requirement = {
      id,
      projectId,
      title,
      ...(body.description?.trim() ? { description: body.description.trim() } : {}),
      teamId,
      ownerId,
      ...(body.priority?.trim() ? { priority: body.priority.trim() } : {}),
      ...(body.dueDate?.trim() ? { dueDate: body.dueDate.trim() } : {}),
      lifecycle: 'draft',
      templateRefId: body.templateRefId?.trim() || 'dlc/default-flow',
      templateRefVersion: body.templateRefVersion?.trim() || 'v1.0.0',
      createdBy: body.ownerId,
      createdAt: now(),
      updatedAt: now(),
    };
    await org.requirements.save(req);

    for (const input of body.stageAssignments ?? []) {
      const stageId = requireString(input.stageId, 'stageAssignments[].stageId');
      const ownerIds = Array.isArray(input.ownerIds) ? input.ownerIds.map(String) : [];
      if (ownerIds.length === 0) {
        throw Object.assign(new Error(`阶段 ${stageId} 负责人不能为空`), { statusCode: 400 });
      }
      const assignment: StageAssignment = {
        id: uuid(),
        requirementId: id,
        stageId,
        ownerIds,
        approverIds: Array.isArray(input.approverIds) ? input.approverIds.map(String) : [],
        reviewRequired: input.reviewRequired === true,
        createdAt: now(),
        updatedAt: now(),
      };
      await org.stageAssignments.save(assignment);
    }

    return { ...req, stageAssignments: await org.stageAssignments.listByRequirement(id) };
  });

  app.get<{ Params: { id: string } }>('/api/v1/requirements/:id', async (request) => {
    const req = await org.requirements.get(request.params.id);
    if (req === undefined) throw new OrgNotFoundError(`需求不存在: ${request.params.id}`);
    return { ...req, stageAssignments: await org.stageAssignments.listByRequirement(req.id) };
  });

  app.put<{ Params: { id: string } }>(
    '/api/v1/requirements/:id/stage-assignments',
    async (request) => {
      const req = await org.requirements.get(request.params.id);
      if (req === undefined) throw new OrgNotFoundError(`需求不存在: ${request.params.id}`);
      const body = (request.body ?? {}) as { stageAssignments?: StageAssignmentInput[] };
      for (const input of body.stageAssignments ?? []) {
        const stageId = requireString(input.stageId, 'stageAssignments[].stageId');
        const ownerIds = Array.isArray(input.ownerIds) ? input.ownerIds.map(String) : [];
        if (ownerIds.length === 0) {
          throw Object.assign(new Error(`阶段 ${stageId} 负责人不能为空`), { statusCode: 400 });
        }
        // 同 (requirementId, stageId) 幂等覆盖
        const existing = (await org.stageAssignments.listByRequirement(req.id)).find(
          (a) => a.stageId === stageId,
        );
        const assignment: StageAssignment = {
          id: existing?.id ?? uuid(),
          requirementId: req.id,
          stageId,
          ownerIds,
          approverIds: Array.isArray(input.approverIds) ? input.approverIds.map(String) : [],
          reviewRequired: input.reviewRequired === true,
          createdAt: existing?.createdAt ?? now(),
          updatedAt: now(),
        };
        await org.stageAssignments.save(assignment);
      }
      return org.stageAssignments.listByRequirement(req.id);
    },
  );

  app.post<{ Params: { id: string } }>('/api/v1/requirements/:id/start', async (request) => {
    const req = await org.requirements.get(request.params.id);
    if (req === undefined) throw new OrgNotFoundError(`需求不存在: ${request.params.id}`);
    const result = await flowEngine.start({ projectId: req.projectId });
    req.lifecycle = 'active';
    req.currentStage = req.currentStage ?? 'prepare';
    req.updatedAt = now();
    await org.requirements.save(req);
    return result;
  });
}
