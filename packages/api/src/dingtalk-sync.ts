/**
 * @dlc/api — 钉钉通讯录同步骨架（读环境变量，配置就绪即用）。
 *
 * 流程（企业自建应用 access_token + 通讯录只读权限）：
 *   POST /api/v1/auth/dingtalk/sync → 拿企业 access_token（gettoken）→
 *   拉部门树（topapi/v2/department/listsub，dept_id=1 起递归全层级）→ 逐部门拉用户
 *   （topapi/v2/user/list，cursor 0 / size 100）→ upsert 到 @dlc/org 仓储：
 *   用户按 dingtalkUnionId 幂等、部门按 code=dept_id 幂等、成员按 teamId+userId 幂等。
 *
 * 配置（全部走 env，不落库、不写死）：
 *   DINGTALK_APP_KEY / DINGTALK_APP_SECRET
 * 未配置时端点返回 503 + 明确提示（不静默失败）。
 *
 * 说明：
 *  - 与 dingtalk.ts（登录）相互独立、不 import 它，避免耦合；只共享同一组
 *    DINGTALK_* 环境变量约定。
 *  - 用户分页已实现（has_more / next_cursor 循环）；部门递归全层级：一级 =
 *    listsub(dept_id=1) 直系子部门（Team.parentId 空），二级 = 对每个一级部门再
 *    listsub（Team.parentId = 一级团队 id）。Team 仍最多两级，三级及更深部门的
 *    成员挂到最近二级团队（org 团队模型最多两级，见 packages/org/src/types.ts
 *    的 Team.parentId 注释）。
 */
import type { FastifyInstance } from 'fastify';
import type { OrgRepository, Team, TeamMember, User } from '@dlc/org';
import { syncIdentitySnapshot } from './identity-sync.js';

function env(name: string): string | undefined {
  const v = process.env[name];
  return v && v.trim() !== '' ? v.trim() : undefined;
}

function config(): { appKey: string; appSecret: string } | undefined {
  const appKey = env('DINGTALK_APP_KEY');
  const appSecret = env('DINGTALK_APP_SECRET');
  if (!appKey || !appSecret) return undefined;
  return { appKey, appSecret };
}

function uuid(): string {
  return crypto.randomUUID();
}

function now(): string {
  return new Date().toISOString();
}

/** 钉钉开放平台调用失败（HTTP 非 2xx 或 errcode 明确非 0）→ 统一 502。 */
function dingtalkError(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 502 });
}

/** 钉钉 API 业务失败判定（errcode 缺失时按成功宽松处理，只信明确的非 0）。 */
function apiFailed(body: { errcode?: number }, res: { ok: boolean }): boolean {
  return !res.ok || (typeof body.errcode === 'number' && body.errcode !== 0);
}

/** 拿企业 access_token（gettoken，钉钉旧版 oapi 开放 API）。 */
async function fetchDingtalkToken(cfg: { appKey: string; appSecret: string }): Promise<string> {
  // 新版：企业内部应用 accessToken（clientId 应用，旧版 gettoken 已废弃返回 Illegal appKey）
  const res = await fetch('https://api.dingtalk.com/v1.0/oauth2/accessToken', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ appKey: cfg.appKey, appSecret: cfg.appSecret }),
  });
  const body = (await res.json()) as { accessToken?: string; code?: string; message?: string };
  if (!res.ok || !body.accessToken) {
    throw dingtalkError(`钉钉拿 access_token 失败: ${body.message ?? res.status}`);
  }
  return body.accessToken;
}

interface DingtalkDept {
  dept_id: number;
  name: string;
  /** 上级部门 id（一级部门为钉钉根部门 1；全层级递归均记录）。 */
  parent_dept_id?: number;
  /** 部门层级：1=一级团队、2=二级团队、3=三级…（depth<=2 才落 Team）。 */
  depth?: number;
  /** 该部门用户挂到的「团队部门」dept_id：depth<=2 是自己，depth>=3 是最近二级部门。 */
  teamAncestorDeptId?: number;
}

/** 拉某部门的直系子部门（listsub 单层，不递归）。 */
async function listSubDepartments(token: string, deptId: number): Promise<DingtalkDept[]> {
  const res = await fetch(
    `https://oapi.dingtalk.com/topapi/v2/department/listsub?access_token=${encodeURIComponent(token)}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dept_id: deptId }),
    },
  );
  const body = (await res.json()) as {
    errcode?: number;
    errmsg?: string;
    result?: Array<{ dept_id?: number; name?: string }>;
  };
  if (apiFailed(body, res) || !Array.isArray(body.result)) {
    throw dingtalkError(`钉钉拉部门失败: ${body.errmsg ?? res.status}`);
  }
  return body.result
    .filter((d): d is { dept_id: number; name: string } => typeof d.dept_id === 'number' && typeof d.name === 'string')
    .map((d) => ({ dept_id: d.dept_id, name: d.name }));
}

/**
 * 拉部门树（递归全层级）：从 dept_id=1 起 DFS 递归 listsub，返回全部部门的扁平数组。
 * 每个子部门记录 parent_dept_id / depth / teamAncestorDeptId：
 *  - depth=1 为一级团队部门（listsub(dept_id=1) 直系子部门，teamAncestorDeptId 是自己）；
 *  - depth=2 为二级团队部门（teamAncestorDeptId 是自己）；
 *  - depth>=3 不落 Team，teamAncestorDeptId 继承父级 = 最近二级部门的 dept_id，
 *    其成员挂到该二级团队。
 */
async function fetchDepartments(token: string): Promise<DingtalkDept[]> {
  const all: DingtalkDept[] = [];

  async function collect(deptId: number, parent: DingtalkDept | undefined, depth: number): Promise<void> {
    for (const child of await listSubDepartments(token, deptId)) {
      const dept: DingtalkDept = {
        dept_id: child.dept_id,
        name: child.name,
        parent_dept_id: deptId,
        depth: depth + 1,
        // 父层 depth<2（父为根或一级）时子部门自己是团队部门；否则继承父级的
        // teamAncestorDeptId（depth>=3 时即最近二级部门）。
        teamAncestorDeptId: depth < 2 ? child.dept_id : parent?.teamAncestorDeptId,
      };
      all.push(dept);
      await collect(child.dept_id, dept, depth + 1);
    }
  }

  // 递归起点：collect(dept_id=1, parent=undefined, depth=0)，
  // listsub(1) 返回的直系子部门 depth=1（一级团队部门）。
  await collect(1, undefined, 0);
  return all;
}

interface DingtalkUser {
  unionid: string;
  name: string;
  avatar?: string;
  userid?: string;
}

/** 拉某个部门的全部用户（has_more / next_cursor 分页循环）。 */
async function fetchDeptUsers(token: string, deptId: number): Promise<DingtalkUser[]> {
  const all: DingtalkUser[] = [];
  let cursor = 0;
  let hasMore = true;
  while (hasMore) {
    const res = await fetch(
      `https://oapi.dingtalk.com/topapi/v2/user/list?access_token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dept_id: deptId, cursor, size: 100 }),
      },
    );
    const body = (await res.json()) as {
      errcode?: number;
      errmsg?: string;
      result?: {
        list?: Array<{ unionid?: string; name?: string; avatar?: string; userid?: string }>;
        has_more?: boolean;
        next_cursor?: number;
      };
    };
    if (apiFailed(body, res) || !Array.isArray(body.result?.list)) {
      throw dingtalkError(`钉钉拉部门用户失败: ${body.errmsg ?? res.status}`);
    }
    all.push(
      ...body.result.list
        .filter(
          (u): u is { unionid: string; name: string; avatar?: string; userid?: string } =>
            typeof u.unionid === 'string' && typeof u.name === 'string',
        )
        .map((u) => ({
          unionid: u.unionid,
          name: u.name,
          ...(u.avatar ? { avatar: u.avatar } : {}),
          ...(u.userid ? { userid: u.userid } : {}),
        })),
    );
    // 分页：has_more 且 next_cursor 合法则继续，否则结束。
    if (body.result.has_more === true && typeof body.result.next_cursor === 'number') {
      cursor = body.result.next_cursor;
    } else {
      hasMore = false;
    }
  }
  return all;
}

/** upsert 用户：按 dingtalkUnionId 查，存在则跳过（幂等），否则新建。 */
async function upsertUser(
  org: OrgRepository,
  info: DingtalkUser,
): Promise<{ user: User; created: boolean }> {
  const existing = await org.users.getByUnionId(info.unionid);
  if (existing) return { user: existing, created: false };
  const user: User = {
    id: uuid(),
    dingtalkUnionId: info.unionid,
    ...(info.userid ? { dingtalkUserId: info.userid } : {}),
    name: info.name,
    ...(info.avatar ? { avatar: info.avatar } : {}),
    authSource: 'dingtalk',
    status: 'active',
    createdAt: now(),
    updatedAt: now(),
  };
  await org.users.save(user);
  return { user, created: true };
}

/**
 * upsert 部门：按 code=String(dept_id) 查，存在则跳过（幂等），否则新建。
 * parentId = 上级团队 id（二级部门传一级团队 id；一级部门不传 → Team.parentId 空）。
 */
async function upsertTeam(
  org: OrgRepository,
  dept: DingtalkDept,
  parentId?: string,
): Promise<{ team: Team; created: boolean }> {
  const code = String(dept.dept_id);
  const existing = await org.teams.getByCode(code);
  if (existing) {
    // 幂等：已存在则跳过；若旧数据缺 parentId（更早版本同步过的部门）则补上，保证树形关系正确
    if (parentId !== undefined && (existing.parentId === undefined || existing.parentId === '')) {
      const patched: Team = { ...existing, parentId, updatedAt: now() };
      await org.teams.save(patched);
      return { team: patched, created: false };
    }
    return { team: existing, created: false };
  }
  const team: Team = {
    id: uuid(),
    code,
    name: dept.name,
    ...(parentId !== undefined ? { parentId } : {}),
    createdAt: now(),
    updatedAt: now(),
  };
  await org.teams.save(team);
  return { team, created: true };
}

/** upsert 成员：部门内 (teamId, userId) 已存在则跳过（幂等），否则新建（role=member）。 */
async function upsertMember(org: OrgRepository, teamId: string, userId: string): Promise<boolean> {
  const existing = (await org.members.listByTeam(teamId)).some((m) => m.userId === userId);
  if (existing) return false;
  const member: TeamMember = { id: uuid(), teamId, userId, role: 'member', createdAt: now() };
  await org.members.save(member);
  return true;
}

/** 同步统计（本次实际新建数；已存在跳过不计数，故二次同步全 0）。 */
export interface DingtalkSyncStats {
  syncedUsers: number;
  syncedTeams: number;
  syncedMembers: number;
  /** 新模型（space/membership/identity_link）同步统计 */
  identity?: {
    linkedIdentities: number;
    createdSpaces: number;
    renamedSpaces: number;
    addedMembers: number;
    removedMembers: number;
    changeRequests: number;
  };
}

/** 执行一次通讯录全量同步（幂等 upsert，返回本次新建统计）。 */
async function runDingtalkSync(org: OrgRepository, cfg: { appKey: string; appSecret: string }): Promise<DingtalkSyncStats> {
  const token = await fetchDingtalkToken(cfg);
  const departments = await fetchDepartments(token);

  const stats: DingtalkSyncStats = { syncedUsers: 0, syncedTeams: 0, syncedMembers: 0 };

  // 部门落 Team（最多两级）：depth=1 一级（parent 空）并记录 dept_id → teamId，
  // depth=2 二级（parentId = 一级团队 id）。depth>=3 的部门不落 Team。
  const teamIdByDeptId = new Map<number, string>();
  for (const dept of departments.filter((d) => d.depth === 1)) {
    const { team, created } = await upsertTeam(org, dept);
    if (created) stats.syncedTeams += 1;
    teamIdByDeptId.set(dept.dept_id, team.id);
  }
  for (const dept of departments.filter((d) => d.depth === 2)) {
    // 一级部门因数据问题未落 Team 时，parentId 为空 → 该部门退化为一级团队（防御性兜底）
    const parentId = dept.parent_dept_id !== undefined ? teamIdByDeptId.get(dept.parent_dept_id) : undefined;
    const { team, created } = await upsertTeam(org, dept, parentId);
    if (created) stats.syncedTeams += 1;
    teamIdByDeptId.set(dept.dept_id, team.id);
  }

  // 新模型投影输入：部门→org space（sourceRef=dept_id），用户→identity_link
  const identityNodes: Array<{ sourceRef: string; name: string; parentRef?: string; memberRefs: string[] }> = [];
  const identityUsers: Array<{ externalId: string; userId: string }> = [];
  const knownUsers = new Map<string, string>(); // unionid → 内部 userId

  // 用户按所属部门挂成员（遍历全部部门，含三级及更深）：depth<=2 部门挂自己的
  // team；depth>=3 部门挂 teamAncestorDeptId（最近二级部门）的 team。
  for (const dept of departments) {
    const teamId =
      teamIdByDeptId.get(dept.dept_id) ??
      (dept.teamAncestorDeptId !== undefined ? teamIdByDeptId.get(dept.teamAncestorDeptId) : undefined);
    const users = await fetchDeptUsers(token, dept.dept_id);
    for (const du of users) {
      const { user, created: userCreated } = await upsertUser(org, du);
      if (userCreated) stats.syncedUsers += 1;
      if (!knownUsers.has(du.unionid)) {
        knownUsers.set(du.unionid, user.id);
        identityUsers.push({ externalId: du.unionid, userId: user.id });
      }
      // 防御：该部门及团队祖先都未落 Team → 不挂成员，但用户仍 upsert。
      if (teamId === undefined) continue;
      if (await upsertMember(org, teamId, user.id)) stats.syncedMembers += 1;
    }
    // 新模型：每个部门（含三级）都是独立 space，成员用 unionid
    identityNodes.push({
      sourceRef: String(dept.dept_id),
      name: dept.name,
      ...(dept.parent_dept_id !== undefined ? { parentRef: String(dept.parent_dept_id) } : {}),
      memberRefs: users.map((u) => u.unionid),
    });
  }

  // 投影到新模型（与旧 Team 写入并行，向后兼容）
  stats.identity = await syncIdentitySnapshot(org, {
    provider: 'dingtalk',
    nodes: identityNodes,
    users: identityUsers,
  });

  return stats;
}

export interface DingtalkSyncRoutesDeps {
  org: OrgRepository;
}

/** 注册钉钉通讯录同步路由（在 buildApp 内调用）。 */
export function registerDingtalkSyncRoutes(app: FastifyInstance, deps: DingtalkSyncRoutesDeps): void {
  const { org } = deps;

  app.post('/api/v1/auth/dingtalk/sync', { preHandler: app.requireAuth }, async (_request, reply) => {
    const cfg = config();
    if (!cfg) {
      return reply.code(503).send({
        ok: false,
        error: { name: 'ConfigMissing', message: '钉钉未配置（DINGTALK_* 环境变量）' },
      });
    }
    return runDingtalkSync(org, cfg);
  });
}
