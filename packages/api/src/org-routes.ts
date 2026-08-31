/**
 * @dlc/api — 组织与需求管理路由（认证 / 团队 / 成员 / 需求 / 阶段分配 / 用户）。
 *
 * MVP 认证：本地登录兜底（按姓名登录/注册，返回用户），钉钉接入前用 X-User-Id header 作伪会话；
 * 用户表已预留钉钉字段（dingtalkUnionId/UserId），后续切钉钉登录只改认证路由、不动数据模型。
 */
import type { FastifyInstance } from 'fastify';
import type {
  ApprovalLog,
  OrgRepository,
  Requirement,
  RequirementTemplate,
  StageAssignment,
  Team,
  User,
} from '@dlc/org';
import type { FlowEngineImpl } from '@dlc/orc-flow';
import { hashPassword, verifyPassword } from './password.js';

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
  /** 流程模板 id（选模板带出阶段；缺省用内置默认模板） */
  templateId?: string;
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

  app.post('/api/v1/auth/register', async (request) => {
    const body = (request.body ?? {}) as { username?: string; password?: string; name?: string };
    const username = requireString(body.username, 'username');
    const password = requireString(body.password, 'password');
    if (password.length < 6) {
      throw Object.assign(new Error('密码至少 6 位'), { statusCode: 400 });
    }
    if ((await org.users.getByUsername(username)) !== undefined) {
      throw new OrgConflictError(`用户名已存在: ${username}`);
    }
    const user: User = {
      id: uuid(),
      username,
      passwordHash: hashPassword(password),
      name: body.name?.trim() || username,
      authSource: 'local',
      status: 'active',
      createdAt: now(),
      updatedAt: now(),
    };
    await org.users.save(user);
    const { passwordHash: _ph, ...safe } = user;
    return safe;
  });

  app.post('/api/v1/auth/login', async (request) => {
    const body = (request.body ?? {}) as { username?: string; password?: string };
    const username = requireString(body.username, 'username');
    const password = requireString(body.password, 'password');
    const user = await org.users.getByUsername(username);
    if (user === undefined || user.passwordHash === undefined || !verifyPassword(password, user.passwordHash)) {
      throw Object.assign(new Error('用户名或密码错误'), { statusCode: 401 });
    }
    if (user.status !== 'active') {
      throw Object.assign(new Error('账号已停用'), { statusCode: 401 });
    }
    const { passwordHash: _ph, ...safe } = user;
    return safe;
  });

  app.get('/api/v1/auth/me', async (request) => {
    const userId = currentUserId(request as unknown as { headers: Record<string, unknown> });
    if (userId === undefined) throw Object.assign(new Error('未登录'), { statusCode: 401 });
    const user = await org.users.get(userId);
    if (user === undefined) throw new OrgNotFoundError(`用户不存在: ${userId}`);
    const { passwordHash: _ph, ...safe } = user;
    return safe;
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
  // 流程模板（可定制：阶段 + 审批开关，不含人）
  // =========================================================================

  app.get('/api/v1/templates', async () => org.templates.list(true));

  app.post('/api/v1/templates', async (request) => {
    const body = (request.body ?? {}) as {
      code?: string;
      name?: string;
      version?: string;
      stages?: { stageId: string; approvalRequired?: boolean; reviewRequired?: boolean }[];
    };
    const code = requireString(body.code, 'code');
    const name = requireString(body.name, 'name');
    const version = body.version?.trim() || 'v1.0.0';
    const stages = (body.stages ?? []).map((s) => ({
      stageId: requireString(s.stageId, 'stages[].stageId'),
      approvalRequired: s.approvalRequired === true,
      reviewRequired: s.reviewRequired === true,
    }));
    if (stages.length === 0) {
      throw Object.assign(new Error('至少一个阶段'), { statusCode: 400 });
    }
    const template: RequirementTemplate = {
      id: uuid(),
      code,
      name,
      version,
      stages,
      enabled: true,
      createdAt: now(),
      updatedAt: now(),
    };
    await org.templates.save(template);
    return template;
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

    // 选模板带出阶段：templateId 优先，回退 templateRefId/version 显式值，再回退内置默认。
    // 缺口①：统一存 flow 的 FlowTemplate id —— org 模板 code ↔ flow id 映射（dlc/{code}，
    // 如 default-flow ↔ dlc/default-flow，见 @dlc/orc-flow DEFAULT_TEMPLATE），使 compose 的
    // resolveTemplate 能按 templateRefId 在流程模板仓库查到对应 FlowTemplate；未选模板回退内置默认。
    const template = body.templateId ? await org.templates.get(body.templateId) : undefined;
    const flowRefId = (code: string): string => (code.startsWith('dlc/') ? code : `dlc/${code}`);
    const templateRefId =
      body.templateRefId?.trim() ??
      (template !== undefined ? flowRefId(template.code) : 'dlc/default-flow');
    const templateRefVersion = body.templateRefVersion?.trim() ?? template?.version ?? 'v1.0.0';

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
      templateRefId,
      templateRefVersion,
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
    // 缺口①兜底：start 前确保需求已有 templateRefId/templateRefVersion（历史数据 / 绕过路由
    // 直接落库的需求可能缺失），缺失则补内置默认（dlc/default-flow@v1.0.0，assemble 已入仓），
    // 保证 compose 的 resolveTemplate 按模板引用可解析。
    const templateRefId = req.templateRefId?.trim() || 'dlc/default-flow';
    const templateRefVersion = req.templateRefVersion?.trim() || 'v1.0.0';
    if (templateRefId !== req.templateRefId || templateRefVersion !== req.templateRefVersion) {
      req.templateRefId = templateRefId;
      req.templateRefVersion = templateRefVersion;
      req.updatedAt = now();
      await org.requirements.save(req);
    }
    const result = await flowEngine.start({ projectId: req.projectId });
    req.lifecycle = 'active';
    req.currentStage = req.currentStage ?? 'prepare';
    req.updatedAt = now();
    await org.requirements.save(req);
    return result;
  });

  // =========================================================================
  // 审批（人确认放行：全票通过才流转，任一人打回即打回）
  // =========================================================================

  app.get<{ Params: { id: string } }>('/api/v1/requirements/:id/approvals', async (request) => {
    const req = await org.requirements.get(request.params.id);
    if (req === undefined) throw new OrgNotFoundError(`需求不存在: ${request.params.id}`);
    const assignments = await org.stageAssignments.listByRequirement(req.id);
    const logs = await org.approvals.listByRequirement(req.id);
    return assignments.map((a) => {
      const approvers = a.approverIds.length > 0 ? a.approverIds : a.ownerIds;
      const stageLogs = logs.filter((l) => l.stageId === a.stageId);
      const approved = stageLogs.filter((l) => l.decision === 'approve').map((l) => l.approverId);
      const rejected = stageLogs
        .filter((l) => l.decision !== 'approve')
        .map((l) => ({ approverId: l.approverId, decision: l.decision, comment: l.comment }));
      return {
        stageId: a.stageId,
        approvers,
        approved,
        rejected,
        allApproved: approvers.length > 0 && approved.length === approvers.length,
      };
    });
  });

  app.post<{ Params: { id: string; stageId: string } }>(
    '/api/v1/requirements/:id/stages/:stageId/approvals',
    async (request) => {
      const req = await org.requirements.get(request.params.id);
      if (req === undefined) throw new OrgNotFoundError(`需求不存在: ${request.params.id}`);
      const stageId = request.params.stageId;
      const assignment = (await org.stageAssignments.listByRequirement(req.id)).find(
        (a) => a.stageId === stageId,
      );
      // 确认人集合：填了审批人用审批人，否则由阶段负责人全票确认
      const approvers = assignment
        ? assignment.approverIds.length > 0
          ? assignment.approverIds
          : assignment.ownerIds
        : [];
      if (approvers.length === 0) {
        throw Object.assign(new Error(`阶段 ${stageId} 未设置负责人/审批人`), { statusCode: 400 });
      }

      const body = (request.body ?? {}) as {
        approverId?: string;
        decision?: ApprovalLog['decision'];
        comment?: string;
      };
      const approverId = requireString(body.approverId, 'approverId');
      const decision: ApprovalLog['decision'] =
        body.decision === 'reject' || body.decision === 'request-changes'
          ? body.decision
          : 'approve';
      if (!approvers.includes(approverId)) {
        throw Object.assign(new Error('你不是该阶段的确认人'), { statusCode: 403 });
      }

      // 记录裁决（每人每阶段唯一，UPSERT 覆盖）
      const log: ApprovalLog = {
        id: uuid(),
        requirementId: req.id,
        stageId,
        approverId,
        decision,
        ...(body.comment?.trim() ? { comment: body.comment.trim() } : {}),
        createdAt: now(),
      };
      await org.approvals.save(log);

      // 打回：立即流转（request-changes 重做 / reject 终止）
      if (decision !== 'approve') {
        await flowEngine.submitDecision({
          requestId: uuid(),
          projectId: req.projectId,
          stageId,
          decision: { decision, reviewer: approverId, comment: body.comment?.trim(), timestamp: now() },
        });
        return { stageId, decision, advanced: true };
      }

      // 通过：判断是否全票，全票才放行
      const logs = await org.approvals.listByRequirement(req.id);
      const approvedIds = new Set(
        logs.filter((l) => l.stageId === stageId && l.decision === 'approve').map((l) => l.approverId),
      );
      const pending = approvers.filter((id) => !approvedIds.has(id));
      if (pending.length === 0) {
        await flowEngine.submitDecision({
          requestId: uuid(),
          projectId: req.projectId,
          stageId,
          decision: { decision: 'approve', reviewer: approverId, comment: body.comment?.trim(), timestamp: now() },
        });
        return { stageId, decision: 'approve', allApproved: true, advanced: true };
      }
      return { stageId, decision: 'approve', allApproved: false, pending };
    },
  );
}
