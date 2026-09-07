/**
 * @dlc/api — 组织与需求管理路由（认证 / 团队 / 成员 / 需求 / 阶段分配 / 用户）。
 *
 * MVP 认证：本地登录兜底（按姓名登录/注册，返回用户），钉钉接入前用 X-User-Id header 作伪会话；
 * 用户表已预留钉钉字段（dingtalkUnionId/UserId），后续切钉钉登录只改认证路由、不动数据模型。
 *
 * 钉钉通讯录同步：POST /api/v1/auth/dingtalk/sync 已注册（见 dingtalk-sync.ts，
 * app.ts 调用 registerDingtalkSyncRoutes）—— 配好 DINGTALK_APP_KEY / DINGTALK_APP_SECRET
 * 环境变量后调用该端点即可把钉钉通讯录（部门→用户→成员）upsert 进 @dlc/org 仓储；
 * 未配置时端点返回 503 + 明确提示。用户数据源优先级：钉钉同步（生产）> 种子用户
 * （assemble 空库 bootstrap，见 compose.ts seedDefaultUsers）> 本地注册。
 */
import type { FastifyInstance } from 'fastify';
import type { ConfigService, PublishResult } from '@dlc/contracts-internal';
import type { FlowTemplate, PipelineJson, StageNode } from '@dlc/contracts';
import { ConfigError, type TemplateRepository } from '@dlc/orc-config';
import {
  DEFAULT_TEMPLATE_REF,
  isGlobalAdmin,
  resolveTeamTemplate,
  type ApprovalLog,
  type OrgRepository,
  type ReassignmentAudit,
  type Requirement,
  type RequirementLifecycle,
  type RequirementTemplate,
  type StageAssignment,
  type Team,
  type User,
} from '@dlc/org';
import type { EngineRuntime } from './compose.js';
import { hashPassword, verifyPassword } from './password.js';
import { signSessionToken } from './session.js';
import {
  assertCanDelegateSubAdmin,
  assertCanMaintainTeam,
  assertCanReassign,
  isTeamLead,
} from './permissions.js';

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

/** 请求体最小字段断言，避免 undefined 穿透。 */
function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw Object.assign(new Error(`${field} 必填`), { statusCode: 400 });
  }
  return value.trim();
}

/** flow 模板端点请求体（POST 必填 name；PUT 的 version 必填用于定位版本行；id 仅 POST）。 */
interface FlowTemplateBody {
  id?: string;
  version?: string;
  name?: string;
  scope?: FlowTemplate['scope'];
  nodes?: unknown;
  changelog?: string;
}

/** 契约 StageNode.libraryRef 取值（9 预置阶段，F-1000a 团队只组装不新建）。 */
const FLOW_LIBRARY_REFS = new Set([
  'prepare',
  'requirement',
  'architecture',
  'test-strategy',
  'test-case',
  'develop',
  'code-review',
  'test',
  'document',
]);

/**
 * 解析请求体 nodes → StageNode[]（形状校验：非空数组、stageId/libraryRef 必填、libraryRef
 * 在预置阶段库内、dependsOn 为数组且 nodeId 必填）。F-1005 完整校验（无环/连通/必做齐备）
 * 由 publish→active 前置执行，这里只做 HTTP 层形状校验。
 */
function parseFlowNodes(raw: unknown): StageNode[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw Object.assign(new Error('nodes 至少一个阶段节点'), { statusCode: 400 });
  }
  return raw.map((n, i) => {
    const node = (n ?? {}) as Record<string, unknown>;
    const stageId = requireString(node.stageId, `nodes[${i}].stageId`);
    const libraryRef = requireString(node.libraryRef, `nodes[${i}].libraryRef`);
    if (!FLOW_LIBRARY_REFS.has(libraryRef)) {
      throw Object.assign(
        new Error(`nodes[${i}].libraryRef=${libraryRef} 不在预置阶段库内（F-1000a）`),
        { statusCode: 400 },
      );
    }
    const dependsOn: StageNode['dependsOn'] = Array.isArray(node.dependsOn)
      ? (node.dependsOn as { nodeId?: unknown; waitFor?: unknown }[]).map((d, j) => ({
          nodeId: requireString(d.nodeId, `nodes[${i}].dependsOn[${j}].nodeId`),
          waitFor: d.waitFor === 'any' ? ('any' as const) : ('all' as const),
        }))
      : [];
    const out: StageNode = {
      stageId,
      libraryRef: libraryRef as StageNode['libraryRef'],
      dependsOn,
      ...(node.mode === 'manual' || node.mode === 'skip' ? { mode: node.mode } : {}),
    };
    if (typeof node.optional === 'boolean') out.optional = node.optional;
    // 阶段文档类型（批次3 #4）：docTypes = [{ key, name, required?, audience? }]，模板级配置透传
    if (Array.isArray(node.docTypes)) {
      const docTypes: StageNode['docTypes'] = [];
      for (const [j, dt] of node.docTypes.entries()) {
        const doc = (dt ?? {}) as Record<string, unknown>;
        const key = requireString(doc.key, `nodes[${i}].docTypes[${j}].key`);
        const name = requireString(doc.name, `nodes[${i}].docTypes[${j}].name`);
        const entry: NonNullable<StageNode['docTypes']>[number] = { key, name };
        if (typeof doc.required === 'boolean') entry.required = doc.required;
        if (doc.audience === 'ai' || doc.audience === 'human' || doc.audience === 'both') {
          entry.audience = doc.audience;
        }
        docTypes.push(entry);
      }
      if (docTypes.length > 0) out.docTypes = docTypes;
    }
    return out;
  });
}

/** ConfigError（orc-config 域错误）→ 带 statusCode 的 HTTP 错误（app.ts 统一映射）。 */
function flowConfigErrorToHttp(err: ConfigError): Error {
  const status =
    err.code === 'TEMPLATE_NOT_FOUND'
      ? 404
      : err.code === 'VALIDATION_FAILED'
        ? 422
        : err.code === 'INVALID_TRANSITION'
          ? 409
          : 500;
  return Object.assign(new Error(err.message), {
    statusCode: status,
    name: `FlowConfigError:${err.code}`,
  });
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
  /** 可选：创建时只选模板、不选团队的需求可省略（需求可无团队） */
  teamId?: string;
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
  flowEngine: EngineRuntime;
  /** flow 模板仓储（orc-config TemplateRepository：save/get/list/delete，FlowTemplate CRUD 数据源）。 */
  templateRepository: TemplateRepository;
  /** 配置服务（publish：draft→in-review→active 版本化发布流转，F-1004/F-1005）。 */
  configService: ConfigService;
  /** 会话签名密钥（登录/注册签发 token；来自 assemble().sessionSecret）。 */
  sessionSecret: string;
}

/** 注册组织与需求管理路由（在 buildApp 内调用）。 */
export function registerOrgRoutes(app: FastifyInstance, deps: OrgRoutesDeps): void {
  const { org, flowEngine, templateRepository, configService, sessionSecret } = deps;

  // ---- 读侧对账：流程引擎进度 → 回写需求 lifecycle/currentStage ----
  // 需求实体的 lifecycle/currentStage 目前只在 start 时写 active + prepare；流程引擎（尤其
  // Temporal worker）跑完所有阶段后不回写 org，导致列表「9/9 done」但 lifecycle 仍 active、
  // currentStage 仍 prepare。这里在 list/detail 读侧按 pipeline 阶段状态对账落库：
  //   - 全部阶段 done/skipped → lifecycle=done（currentStage 停在末阶段）；
  //   - 存在 failed/blocked → 保持 active（需 retry），currentStage 指向该阶段；
  //   - 否则 active，currentStage 指向第一个非 done/skipped 阶段（in-progress/needs-review/pending）。
  // 对账是幂等 + best-effort 的：引擎不可用/模板缺失/落库失败都静默跳过，绝不阻断列表/详情读取。
  const FLOW_DONE_STATUSES = new Set(['done', 'skipped']);
  const FLOW_BAD_STATUSES = new Set(['failed', 'blocked']);

  /** 阶段拓扑序（优先模板 nodes 序，回退 pipeline 键序）；缺失/异常时退回空数组 → 不判 done。 */
  async function orderedStageIdsOf(req: Requirement, pipeline: PipelineJson): Promise<string[]> {
    try {
      const tpl = await templateRepository.get(req.templateRefId, req.templateRefVersion);
      if (tpl !== undefined && tpl.nodes.length > 0) return tpl.nodes.map((n) => n.stageId);
    } catch {
      /* 模板查不到/异常 → 退回 pipeline 键序 */
    }
    return Object.keys(pipeline.stages);
  }

  async function reconcileRequirement(req: Requirement): Promise<Requirement> {
    if (req.lifecycle !== 'active') return req;
    let pipeline: PipelineJson;
    try {
      pipeline = await flowEngine.getPipeline(req.projectId);
    } catch {
      // workflow 不存在（引擎重启/未启动/历史数据）→ 不覆盖，保持原状
      return req;
    }
    const ordered = await orderedStageIdsOf(req, pipeline);
    let nextLifecycle: RequirementLifecycle = 'active';
    let nextStage = req.currentStage;
    if (ordered.length > 0 && ordered.every((id) => FLOW_DONE_STATUSES.has(pipeline.stages[id]?.status ?? ''))) {
      nextLifecycle = 'done';
      nextStage = ordered[ordered.length - 1];
    } else {
      const bad = ordered.find((id) => FLOW_BAD_STATUSES.has(pipeline.stages[id]?.status ?? ''));
      if (bad !== undefined) {
        nextStage = bad;
      } else {
        const activeStage = ordered.find((id) => !FLOW_DONE_STATUSES.has(pipeline.stages[id]?.status ?? ''));
        if (activeStage !== undefined) nextStage = activeStage;
      }
    }
    if (nextLifecycle === req.lifecycle && nextStage === req.currentStage) return req;
    const updated: Requirement = {
      ...req,
      lifecycle: nextLifecycle,
      ...(nextStage !== undefined ? { currentStage: nextStage } : {}),
      updatedAt: now(),
    };
    try {
      await org.requirements.save(updated);
    } catch (err) {
      console.error(`[org] 需求 ${req.id} 流程状态对账落库失败（读侧仍返回最新值）:`, err);
    }
    return updated;
  }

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
    // 注册只判本地账号冲突：钉钉同名用户（auth_source='dingtalk'）不占本地用户名
    if ((await org.users.getByUsername(username, { authSource: 'local' })) !== undefined) {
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
    return { user: safe, token: signSessionToken(safe.id, sessionSecret) };
  });

  app.post('/api/v1/auth/login', async (request) => {
    const body = (request.body ?? {}) as { username?: string; password?: string };
    const username = requireString(body.username, 'username');
    const password = requireString(body.password, 'password');
    // 用户名密码登录只认本地账号（auth_source='local'）：不误匹配钉钉同名用户
    const user = await org.users.getByUsername(username, { authSource: 'local' });
    if (user === undefined || user.passwordHash === undefined || !verifyPassword(password, user.passwordHash)) {
      throw Object.assign(new Error('用户名或密码错误'), { statusCode: 401 });
    }
    if (user.status !== 'active') {
      throw Object.assign(new Error('账号已停用'), { statusCode: 401 });
    }
    const { passwordHash: _ph, ...safe } = user;
    return { user: safe, token: signSessionToken(safe.id, sessionSecret) };
  });

  app.get('/api/v1/auth/me', { preHandler: app.requireAuth }, async (request) => {
    return request.currentUser;
  });

  // =========================================================================
  // 团队（最多两级：一级团队 → 二级小团队；一级挂默认模板、二级可覆盖）
  // =========================================================================

  app.get('/api/v1/teams', async () => org.teams.list());

  /** 团队树形端点：一级团队嵌套二级小团队（children 缺省空数组）。 */
  app.get('/api/v1/teams/tree', async () => {
    const teams = await org.teams.list();
    const childrenByParent = new Map<string, Team[]>();
    const roots: Team[] = [];
    for (const t of teams) {
      if (t.parentId !== undefined && t.parentId !== '') {
        const arr = childrenByParent.get(t.parentId) ?? [];
        arr.push(t);
        childrenByParent.set(t.parentId, arr);
      } else {
        roots.push(t);
      }
    }
    const withChildren = (t: Team): Team & { children: Team[] } => ({
      ...t,
      children: (childrenByParent.get(t.id) ?? []).map(withChildren),
    });
    return roots.map(withChildren);
  });

  app.post('/api/v1/teams', { preHandler: app.requireAuth }, async (request) => {
    const body = (request.body ?? {}) as {
      code?: string;
      name?: string;
      description?: string;
      /** 上级团队 id（空 = 一级团队；最多两级，二级团队不能再建子团队） */
      parentId?: string;
      /** 挂载模板（org 模板 code → flow id dlc/{code} + 版本；二级可覆盖一级） */
      templateCode?: string;
      /** 显式 flow 模板引用（优先于 templateCode；与 Requirement.templateRefId 同形） */
      templateRefId?: string;
      templateRefVersion?: string;
    };
    const code = requireString(body.code, 'code');
    const name = requireString(body.name, 'name');
    if ((await org.teams.getByCode(code)) !== undefined) {
      throw new OrgConflictError(`团队 code 已存在: ${code}`);
    }

    // 分层权限：一级团队仅全局管理员；二级团队全局管理员或父团队 lead。
    const ctx = { org, currentUser: request.currentUser! };
    const rawParentId = body.parentId?.trim();
    const hasParent = rawParentId !== undefined && rawParentId !== '';
    if (!hasParent) {
      if (!isGlobalAdmin(request.currentUser)) {
        throw Object.assign(new Error('仅全局管理员可创建一级团队'), { statusCode: 403 });
      }
    } else {
      // 多层级（最多两级）：parentId 非空 → 校验父团队存在且为一级团队（无 parentId）
      const parent = await org.teams.get(rawParentId);
      if (parent === undefined) throw new OrgNotFoundError(`上级团队不存在: ${rawParentId}`);
      if (parent.parentId !== undefined && parent.parentId !== '') {
        throw Object.assign(new Error('最多两级：二级团队不能再建子团队'), { statusCode: 400 });
      }
      if (!isGlobalAdmin(request.currentUser) && !(await isTeamLead(ctx, parent.id))) {
        throw Object.assign(new Error('仅父团队负责人 / 全局管理员可创建子团队'), { statusCode: 403 });
      }
    }

    let parentId: string | undefined;
    if (hasParent) {
      parentId = rawParentId;
    }

    // 模板挂载：显式 templateRefId（flow id）优先，其次 templateCode（org 模板 code → dlc/{code}）
    let templateRefId: string | undefined;
    let templateRefVersion: string | undefined;
    const rawTemplateRefId = body.templateRefId?.trim();
    if (rawTemplateRefId !== undefined && rawTemplateRefId !== '') {
      templateRefId = rawTemplateRefId;
      templateRefVersion = body.templateRefVersion?.trim() || undefined;
    } else {
      const rawTemplateCode = body.templateCode?.trim();
      if (rawTemplateCode !== undefined && rawTemplateCode !== '') {
        const tpl = (await org.templates.list(true)).find((t) => t.code === rawTemplateCode);
        if (tpl !== undefined) {
          templateRefId = tpl.code.startsWith('dlc/') ? tpl.code : `dlc/${tpl.code}`;
          templateRefVersion = tpl.version;
        }
      }
    }

    const team: Team = {
      id: uuid(),
      code,
      name,
      ...(body.description?.trim() ? { description: body.description.trim() } : {}),
      ...(parentId !== undefined ? { parentId } : {}),
      ...(templateRefId !== undefined
        ? { templateRefId, ...(templateRefVersion !== undefined ? { templateRefVersion } : {}) }
        : {}),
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

  app.put<{ Params: { id: string } }>('/api/v1/teams/:id/members', { preHandler: app.requireAuth }, async (request) => {
    const team = await org.teams.get(request.params.id);
    if (team === undefined) throw new OrgNotFoundError(`团队不存在: ${request.params.id}`);
    const ctx = { org, currentUser: request.currentUser! };
    const body = (request.body ?? {}) as {
      userId?: string;
      role?: 'lead' | 'member';
      subAdmin?: boolean;
      functionalRole?: string;
    };
    const userId = requireString(body.userId, 'userId');
    const existingMembers = await org.members.listByTeam(team.id);

    // C2：提升/移交 lead（body.role==='lead'）或委派/回收 subAdmin 均需 lead/全局管理员
    // （assertCanDelegateSubAdmin），禁止 subAdmin 自升 lead。
    // I1：加成员 / 改 role 为 member / 改 functionalRole 均需子管理员或全局管理员
    // （assertCanMaintainTeam）；全局管理员兜底，lead/subAdmin 可维护名单。
    // 两条 guard 对全局管理员均短路放行，故管理员可为新团队立第一个 lead（无需 0 成员例外）。
    if (typeof body.subAdmin === 'boolean' || body.role === 'lead') {
      await assertCanDelegateSubAdmin(ctx, team.id);
    } else {
      await assertCanMaintainTeam(ctx, team.id);
    }

    // 借调/调整角色：同 (teamId,userId) 幂等覆盖 role
    let member = existingMembers.find((m) => m.userId === userId);
    if (member === undefined) {
      member = { id: uuid(), teamId: team.id, userId, role: 'member', createdAt: now() };
    }
    // role 仅在显式提供时应用：部分更新（只带 userId + 新字段）不得静默降级既有角色。
    if (body.role !== undefined) {
      member = { ...member, role: body.role === 'lead' ? 'lead' : 'member' };
    }
    if (typeof body.subAdmin === 'boolean') {
      member = { ...member, subAdmin: body.subAdmin };
    }
    if (typeof body.functionalRole === 'string') {
      const functionalRole = body.functionalRole.trim();
      // 空串表示清空：不写 functionalRole 字段（undefined 语义）
      member = { ...member, ...(functionalRole === '' ? { functionalRole: undefined } : { functionalRole }) };
    }
    await org.members.save(member);
    return member;
  });

  app.delete<{ Params: { id: string; userId: string } }>(
    '/api/v1/teams/:id/members/:userId',
    { preHandler: app.requireAuth },
    async (request) => {
      const team = await org.teams.get(request.params.id);
      if (team === undefined) throw new OrgNotFoundError(`团队不存在: ${request.params.id}`);
      // I1：移除成员需子管理员或全局管理员（assertCanMaintainTeam）。
      await assertCanMaintainTeam({ org, currentUser: request.currentUser! }, team.id);
      await org.members.remove(team.id, request.params.userId);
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

  // 用户状态变更（Task 7a）：MVP 仅全局管理员可禁用/恢复用户（preHandler requireGlobalAdmin）。
  app.patch<{ Params: { id: string } }>(
    '/api/v1/users/:id',
    { preHandler: app.requireGlobalAdmin },
    async (request) => {
      const user = await org.users.get(request.params.id);
      if (user === undefined) throw new OrgNotFoundError(`用户不存在: ${request.params.id}`);
      const body = (request.body ?? {}) as { status?: string };
      const status = body.status;
      if (status !== 'active' && status !== 'disabled') {
        throw Object.assign(new Error('status 仅支持 active / disabled'), { statusCode: 400 });
      }
      const updated: User = { ...user, status, updatedAt: now() };
      await org.users.save(updated);
      const { passwordHash: _ph, ...safe } = updated;
      return safe;
    },
  );

  // =========================================================================
  // 流程模板（可定制：阶段 + 审批开关，不含人）
  // =========================================================================

  app.get<{ Querystring: { includeDisabled?: string } }>('/api/v1/templates', async (request) => {
    // 默认只返回启用（list(true)）；?includeDisabled=true 返回全部（含软删除），供配置台切换回启用。
    const enabledOnly = request.query.includeDisabled !== 'true';
    return org.templates.list(enabledOnly);
  });

  app.post('/api/v1/templates', { preHandler: app.requireAuth }, async (request) => {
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

  app.put<{ Params: { id: string } }>('/api/v1/templates/:id', { preHandler: app.requireAuth }, async (request) => {
    const existing = await org.templates.get(request.params.id);
    if (existing === undefined) throw new OrgNotFoundError(`模板不存在: ${request.params.id}`);
    const body = (request.body ?? {}) as {
      code?: string;
      name?: string;
      version?: string;
      enabled?: boolean;
      stages?: { stageId: string; approvalRequired?: boolean; reviewRequired?: boolean }[];
    };
    // 全量字段覆盖（缺省保留原值）：name/version/code 更新 + stages 重定义 + enabled 可恢复软删除
    const stages =
      body.stages === undefined
        ? existing.stages
        : body.stages.map((s) => ({
            stageId: requireString(s.stageId, 'stages[].stageId'),
            approvalRequired: s.approvalRequired === true,
            reviewRequired: s.reviewRequired === true,
          }));
    if (stages.length === 0) {
      throw Object.assign(new Error('至少一个阶段'), { statusCode: 400 });
    }
    const template: RequirementTemplate = {
      ...existing,
      ...(body.code?.trim() ? { code: body.code.trim() } : {}),
      ...(body.name?.trim() ? { name: body.name.trim() } : {}),
      ...(body.version?.trim() ? { version: body.version.trim() } : {}),
      stages,
      ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
      updatedAt: now(),
    };
    await org.templates.save(template);
    return template;
  });

  app.delete<{ Params: { id: string } }>('/api/v1/templates/:id', { preHandler: app.requireAuth }, async (request) => {
    const existing = await org.templates.get(request.params.id);
    if (existing === undefined) throw new OrgNotFoundError(`模板不存在: ${request.params.id}`);
    // MVP 软删除：TemplateRepository（@dlc/org）无 remove（契约冻结），置 enabled=false 后 save；
    // list(true) 不再返回该模板（get 仍可读，PUT enabled:true 可恢复）。物理删除留集成阶段。
    await org.templates.save({ ...existing, enabled: false, updatedAt: now() });
    return { ok: true, id: request.params.id, disabled: true };
  });

  // =========================================================================
  // flow 流程模板（FlowTemplate CRUD + 发布流转，M-ORC-05 / F-1004/F-1005）
  //   GET    /api/v1/flow-templates              → list（?id= 过滤；版本 新→旧）
  //   POST   /api/v1/flow-templates              → 保存 draft（新建版本；status 强制 draft，
  //                                                状态只经 publish 流转）
  //   PUT    /api/v1/flow-templates/:id          → 更新（body.version 定位版本行；名称/范围/
  //                                                节点/changelog 覆盖，状态不变）
  //   DELETE /api/v1/flow-templates/:id          → 删除（?version= 删指定版本；缺省删该 id 全部
  //                                                版本；FlowTemplate 无 enabled 字段，物理删除）
  //   POST   /api/v1/flow-templates/:id/publish  → 发布（draft→in-review→active，F-1004；in-review
  //                                                →active 前 F-1005 校验；旧 active→superseded）
  // org 的 RequirementTemplate 仍走 /api/v1/templates（code ↔ flow id 映射 dlc/{code}）。
  // =========================================================================

  app.get<{ Querystring: { id?: string } }>('/api/v1/flow-templates', async (request) => {
    return templateRepository.list(request.query.id);
  });

  app.post<{ Body: FlowTemplateBody }>('/api/v1/flow-templates', { preHandler: app.requireAuth }, async (request) => {
    const body = request.body ?? {};
    const name = requireString(body.name, 'name');
    const nodes = parseFlowNodes(body.nodes);
    const id = body.id?.trim() || `flow/${uuid()}`;
    const version = body.version?.trim() || 'v1.0.0';
    if ((await templateRepository.get(id, version)) !== undefined) {
      throw new OrgConflictError(`流程模板 ${id}@${version} 已存在（如需修改请用 PUT）`);
    }
    const template: FlowTemplate = {
      id,
      version,
      name,
      scope: body.scope === 'global' || body.scope === 'project' ? body.scope : 'team',
      status: 'draft', // 新建一律 draft：发布流转（draft→in-review→active）是唯一状态入口
      nodes,
      ...(body.changelog?.trim() ? { changelog: body.changelog.trim() } : {}),
      createdAt: now(),
      updatedAt: now(),
    };
    await templateRepository.save(template);
    return template;
  });

  app.put<{ Params: { id: string }; Body: FlowTemplateBody }>(
    '/api/v1/flow-templates/:id',
    { preHandler: app.requireAuth },
    async (request) => {
      const id = request.params.id;
      const body = request.body ?? {};
      const version = requireString(body.version, 'version');
      const existing = await templateRepository.get(id, version);
      if (existing === undefined) throw new OrgNotFoundError(`流程模板不存在: ${id}@${version}`);
      const scope =
        body.scope === 'global' || body.scope === 'team' || body.scope === 'project'
          ? body.scope
          : existing.scope;
      const template: FlowTemplate = {
        ...existing,
        ...(body.name?.trim() ? { name: body.name.trim() } : {}),
        scope,
        nodes: body.nodes === undefined ? existing.nodes : parseFlowNodes(body.nodes),
        ...(body.changelog !== undefined ? { changelog: body.changelog?.trim() || undefined } : {}),
        updatedAt: now(),
      };
      await templateRepository.save(template);
      return template;
    },
  );

  app.delete<{ Params: { id: string }; Querystring: { version?: string } }>(
    '/api/v1/flow-templates/:id',
    { preHandler: app.requireAuth },
    async (request) => {
      const id = request.params.id;
      const version = request.query.version?.trim();
      if (version !== undefined && version !== '') {
        if ((await templateRepository.get(id, version)) === undefined) {
          throw new OrgNotFoundError(`流程模板不存在: ${id}@${version}`);
        }
        await templateRepository.delete(id, version);
        return { ok: true, id, version, deleted: 1 };
      }
      const all = await templateRepository.list(id);
      if (all.length === 0) throw new OrgNotFoundError(`流程模板不存在: ${id}`);
      for (const t of all) await templateRepository.delete(id, t.version);
      return { ok: true, id, deleted: all.length };
    },
  );

  app.post<{ Params: { id: string }; Body: { version?: string } }>(
    '/api/v1/flow-templates/:id/publish',
    { preHandler: app.requireAuth },
    async (request) => {
      const id = request.params.id;
      const body = (request.body ?? {}) as { version?: string };
      const version = requireString(body.version, 'version');
      const stored = await templateRepository.get(id, version);
      if (stored === undefined) throw new OrgNotFoundError(`流程模板不存在: ${id}@${version}`);
      let result: PublishResult;
      try {
        result = await configService.publish(stored);
      } catch (err) {
        if (err instanceof ConfigError) throw flowConfigErrorToHttp(err);
        throw err;
      }
      const updated = await templateRepository.get(id, result.version);
      return { ok: result.ok, id, version: result.version, status: updated?.status };
    },
  );

  // =========================================================================
  // 需求
  // =========================================================================

  // GET /api/v1/requirements 双形态（向后兼容）：
  //   - 带分页参数（page / pageSize 任一出现）→ { items, total, page, pageSize }：
  //     服务端分页（缺省 pageSize=20、上限 100），主列表 getRequirementsPage 走此形态；
  //   - 不带任何分页参数 → 全量数组 Requirement[]（commit 69a8144 强制分页前的旧行为，
  //     恢复 getRequirements 语义，供需要全量数据的小上下文使用）。
  // 两种形态都支持 teamId 过滤，且都做读侧对账（reconcileRequirement：active 需求按
  // 流程引擎进度回写 lifecycle/currentStage，全部 done/skipped → lifecycle=done）。
  app.get<{ Querystring: { teamId?: string; page?: string; pageSize?: string } }>(
    '/api/v1/requirements',
    async (request) => {
      const { teamId, page: pageRaw, pageSize: pageSizeRaw } = request.query;
      if (pageRaw === undefined && pageSizeRaw === undefined) {
        // 不带任何分页参数 → 全量数组（旧行为）。同样做读侧对账，与旧实现一致。
        const list = await org.requirements.list({ teamId });
        return Promise.all(list.map((req) => reconcileRequirement(req)));
      }
      const page = Math.max(1, Number.parseInt(pageRaw ?? '1', 10) || 1);
      const pageSize = Math.min(100, Math.max(1, Number.parseInt(pageSizeRaw ?? '20', 10) || 20));
      const filter = { teamId };
      const [rows, total] = await Promise.all([
        org.requirements.list({ ...filter, limit: pageSize, offset: (page - 1) * pageSize }),
        org.requirements.count(filter),
      ]);
      // 读侧对账：active 需求按流程引擎进度回写 lifecycle/currentStage（全部 done → done）。
      const items = await Promise.all(rows.map((req) => reconcileRequirement(req)));
      return { items, total, page, pageSize };
    },
  );

  app.post('/api/v1/requirements', { preHandler: app.requireAuth }, async (request) => {
    const body = (request.body ?? {}) as CreateRequirementBody;
    const title = requireString(body.title, 'title');
    // 团队可选：创建时只选模板、不选团队的需求可省略 teamId（需求可无团队）
    const teamId =
      typeof body.teamId === 'string' && body.teamId.trim() !== '' ? body.teamId.trim() : undefined;
    const ownerId = requireString(body.ownerId, 'ownerId');

    const id = uuid();
    const projectId = body.projectId?.trim() || id;
    if ((await org.requirements.getByProjectId(projectId)) !== undefined) {
      throw new OrgConflictError(`项目 ID 已存在: ${projectId}`);
    }

    // 选模板带出阶段：显式选择（表单选 org 模板 templateId / 显式 templateRefId）优先，
    // 否则有团队时按团队挂载链「二级 > 一级 > 默认」解析（resolveTeamTemplate：团队自己挂的模板
    // 优先，其次父团队（一级）挂的，再回退默认 dlc/default-flow）；无团队时直接用默认模板引用兜底。
    // 缺口①：统一存 flow 的 FlowTemplate id —— org 模板 code ↔ flow id 映射（dlc/{code}，
    // 如 default-flow ↔ dlc/default-flow，见 @dlc/orc-flow DEFAULT_TEMPLATE），使 compose 的
    // resolveTemplate 能按 templateRefId 在流程模板仓库查到对应 FlowTemplate。
    const team = teamId !== undefined ? await org.teams.get(teamId) : undefined;
    if (teamId !== undefined && team === undefined) {
      throw new OrgNotFoundError(`团队不存在: ${teamId}`);
    }
    const parent = team?.parentId ? await org.teams.get(team.parentId) : undefined;
    const template = body.templateId ? await org.templates.get(body.templateId) : undefined;
    const flowRefId = (code: string): string => (code.startsWith('dlc/') ? code : `dlc/${code}`);
    const rawRefId = body.templateRefId?.trim();
    const explicitRef =
      rawRefId !== undefined && rawRefId !== ''
        ? {
            templateRefId: rawRefId,
            templateRefVersion:
              body.templateRefVersion?.trim() || DEFAULT_TEMPLATE_REF.templateRefVersion,
          }
        : template !== undefined
          ? { templateRefId: flowRefId(template.code), templateRefVersion: template.version }
          : undefined;
    const { templateRefId, templateRefVersion } =
      explicitRef ?? (team ? resolveTeamTemplate(team, parent, DEFAULT_TEMPLATE_REF) : DEFAULT_TEMPLATE_REF);

    const req: Requirement = {
      id,
      projectId,
      title,
      ...(body.description?.trim() ? { description: body.description.trim() } : {}),
      ...(teamId !== undefined ? { teamId } : {}),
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
    // 读侧对账：active 需求按流程引擎进度回写 lifecycle/currentStage（全部 done → done）。
    const reconciled = await reconcileRequirement(req);
    return { ...reconciled, stageAssignments: await org.stageAssignments.listByRequirement(reconciled.id) };
  });

  app.put<{ Params: { id: string } }>(
    '/api/v1/requirements/:id/stage-assignments',
    { preHandler: app.requireAuth },
    async (request) => {
      const req = await org.requirements.get(request.params.id);
      if (req === undefined) throw new OrgNotFoundError(`需求不存在: ${request.params.id}`);
      // 整段调整分配仅限新建（draft）需求；启动后请用换人端点（Task 4）。
      if (req.lifecycle !== 'draft') {
        throw Object.assign(new Error('仅新建（draft）需求可整段调整分配；启动后请用换人端点'), { statusCode: 409 });
      }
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

  // 换人端点（Task 4）：需求启动后单点换负责人/审批人，挂 requireAuth + 权限 guard + 审计。
  app.post<{ Params: { id: string } }>(
    '/api/v1/requirements/:id/stage-assignments/reassign',
    { preHandler: app.requireAuth },
    async (request) => {
      const req = await org.requirements.get(request.params.id);
      if (req === undefined) throw new OrgNotFoundError(`需求不存在: ${request.params.id}`);
      await assertCanReassign({ org, currentUser: request.currentUser! }, req);
      const body = (request.body ?? {}) as {
        stageId?: string;
        target?: 'owner' | 'approver';
        fromUserId?: string;
        toUserId?: string;
        reason?: string;
      };
      const stageId = requireString(body.stageId, 'stageId');
      const target = body.target === 'approver' ? 'approver' : 'owner';
      const fromUserId = requireString(body.fromUserId, 'fromUserId');
      const toUserId = requireString(body.toUserId, 'toUserId');
      const reason = requireString(body.reason, 'reason');
      if (fromUserId === toUserId) {
        throw Object.assign(new Error('新旧不能为同一人'), { statusCode: 400 });
      }
      const assignment = (await org.stageAssignments.listByRequirement(req.id)).find(
        (a) => a.stageId === stageId,
      );
      if (assignment === undefined) throw new OrgNotFoundError(`阶段不存在: ${stageId}`);
      const list = target === 'owner' ? assignment.ownerIds : assignment.approverIds;
      if (!list.includes(fromUserId)) {
        throw Object.assign(new Error('旧人不在名单中'), { statusCode: 409 });
      }
      if (list.includes(toUserId)) {
        throw Object.assign(new Error('新人已在名单中'), { statusCode: 409 });
      }
      if (target === 'approver' && assignment.approverIds.length === 0) {
        throw Object.assign(new Error('该阶段未设审批人，请换负责人或先设置审批人'), { statusCode: 409 });
      }
      if (req.teamId !== undefined) {
        const members = await org.members.listByTeam(req.teamId);
        if (!members.some((m) => m.userId === toUserId)) {
          throw Object.assign(new Error('接替者必须是团队成员'), { statusCode: 422 });
        }
      }
      const nextIds =
        target === 'owner'
          ? [...assignment.ownerIds.filter((id) => id !== fromUserId), toUserId]
          : [...assignment.approverIds.filter((id) => id !== fromUserId), toUserId];
      const next: StageAssignment = {
        ...assignment,
        ...(target === 'owner' ? { ownerIds: nextIds } : { approverIds: nextIds }),
        updatedAt: now(),
      };
      await org.stageAssignments.save(next);
      const audit: ReassignmentAudit = {
        id: uuid(),
        requirementId: req.id,
        stageId,
        target,
        operatorId: request.currentUser!.id,
        fromUserId,
        toUserId,
        reason,
        createdAt: now(),
      };
      try {
        await org.reassignmentAudits.save(audit);
      } catch (err) {
        console.error('[org] 换人审计写失败（名单已落库，旁路）:', err);
      }
      return { assignment: next, reassignment: audit };
    },
  );

  app.post<{ Params: { id: string } }>('/api/v1/requirements/:id/start', { preHandler: app.requireAuth }, async (request) => {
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
    { preHandler: app.requireAuth },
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
      // I2：approverId 必须与登录身份一致 —— 禁止自报他人身份替投/伪造裁决。
      if (approverId !== request.currentUser!.id) {
        throw Object.assign(new Error('只能以本人身份提交审批'), { statusCode: 403 });
      }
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
