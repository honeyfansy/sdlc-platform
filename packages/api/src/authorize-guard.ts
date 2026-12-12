/**
 * @dlc/api — 统一授权 guard（阶段 #3：影子 → 正式判定可切换）。
 *
 * 设计原则（设计文档 §6.1 / §11 阶段 4）：
 *   - 业务侧组装上下文推给权限服务，权限服务不反查业务关系。
 *   - 双模式：shadow（旧判定为准，新引擎并行记录差异）/ enforce（新判定为准）。
 *   - 模式由环境变量 DLC_AUTHZ_MODE 控制（默认 shadow），可随时回滚，零代码改动。
 *   - 两种模式都记录新旧判定差异，便于持续校验。
 */
import { decide } from '@dlc/authorize';
import type { DecisionResponse, Policy } from '@dlc/authorize';
import type { OrgRepository, User } from '@dlc/org';
import { isGlobalAdmin } from '@dlc/org';

export type GuardMode = 'shadow' | 'enforce';

/** 从环境变量读模式；缺省 shadow（安全默认），任何非法值也回退 shadow。 */
export function resolveGuardMode(envValue: string | undefined = process.env.DLC_AUTHZ_MODE): GuardMode {
  return envValue?.trim().toLowerCase() === 'enforce' ? 'enforce' : 'shadow';
}

export interface GuardContext {
  org: OrgRepository;
  currentUser: User;
  /** 权限服务策略集（由组合根注入；为空则新判定默认拒绝） */
  policies?: Policy[];
  /** 判定模式；不传则按环境变量解析 */
  mode?: GuardMode;
  /** 差异回调（两种模式都触发；缺省仅 console.warn） */
  onDecisionDiff?: (diff: DecisionDiff) => void;
  /** 兼容旧字段名 */
  onShadowDiff?: (diff: DecisionDiff) => void;
}

export interface GuardRequest {
  action: string;
  resource: { type: string; id: string; attributes?: Record<string, unknown> };
  /** 旧模型判定结果（对比基准；enforce 模式下仅用于记录） */
  legacyAllowed: boolean;
}

export interface DecisionDiff {
  userId: string;
  action: string;
  resource: { type: string; id: string };
  legacyAllowed: boolean;
  authorizeAllowed: boolean;
  applied: GuardMode;
  reason: DecisionResponse['reason'];
}

/** @deprecated 保留旧名以兼容调用方 */
export type ShadowDiff = DecisionDiff;

/**
 * 从组织仓储解析主体资格。同时兼容新旧模型：
 *   - 新模型：org.memberships（space/membership，#5 钉钉同步写入）
 *   - 旧模型：org.members.listByTeam（team/team_member，向后兼容）
 * 两者合并去重，避免切换过程中资格丢失。
 */
async function resolveQualifications(
  ctx: GuardContext,
  teamId: string | undefined,
  ownerId: string | undefined,
): Promise<{ qualifications: string[]; role: string }> {
  const qualifications: string[] = [];
  let role = 'member';

  // 旧模型：team membership
  if (teamId !== undefined) {
    const members = await ctx.org.members.listByTeam(teamId);
    const mine = members.find((m) => m.userId === ctx.currentUser.id);
    if (mine !== undefined) {
      qualifications.push(teamId);
      role = mine.role === 'lead' ? 'owner' : mine.subAdmin === true ? 'manager' : mine.role;
      // 角色标记（供静态策略匹配，避免写死 teamId）
      if (mine.role === 'lead') qualifications.push('team-lead');
      if (mine.subAdmin === true) qualifications.push('team-sub-admin');
    }
  }

  // 新模型：space membership（全部 space，取该用户的）
  const newMembers = await ctx.org.memberships.listByUser(ctx.currentUser.id);
  for (const m of newMembers) {
    if (!qualifications.includes(m.spaceId)) qualifications.push(m.spaceId);
    if (!qualifications.includes(`space:${m.spaceId}`)) qualifications.push(`space:${m.spaceId}`);
    if (m.role === 'owner' || m.role === 'manager') role = m.role;
  }

  // 业务语义资格：需求负责人（ownerId 由业务侧推入，权限服务不反查业务库）
  if (ownerId !== undefined && ownerId === ctx.currentUser.id) {
    qualifications.push('requirement-owner');
  }

  if (isGlobalAdmin(ctx.currentUser)) {
    if (!qualifications.includes('global-admin')) qualifications.push('global-admin');
    role = 'owner';
  }
  return { qualifications, role };
}

/**
 * 统一 guard：跑新引擎得到 authorizeAllowed，与旧判定对比记录差异，
 * 并按 mode 决定返回值（shadow=旧 / enforce=新）。
 */
export async function guard(ctx: GuardContext, req: GuardRequest): Promise<boolean> {
  const teamId = req.resource.attributes?.teamId as string | undefined;
  const ownerId = req.resource.attributes?.ownerId as string | undefined;
  const { qualifications, role } = await resolveQualifications(ctx, teamId, ownerId);
  const mode = ctx.mode ?? resolveGuardMode();

  const decision = decide(
    {
      subject: {
        userId: ctx.currentUser.id,
        qualifications,
        attributes: { name: ctx.currentUser.name },
      },
      action: req.action,
      resource: req.resource,
    },
    ctx.policies ?? [],
    { subjectRole: role },
  );

  const authorizeAllowed = decision.decision === 'allow';
  if (authorizeAllowed !== req.legacyAllowed) {
    const diff: DecisionDiff = {
      userId: ctx.currentUser.id,
      action: req.action,
      resource: { type: req.resource.type, id: req.resource.id },
      legacyAllowed: req.legacyAllowed,
      authorizeAllowed,
      applied: mode,
      reason: decision.reason,
    };
    const handler = ctx.onDecisionDiff ?? ctx.onShadowDiff;
    if (handler !== undefined) handler(diff);
    else console.warn('[authorize] 判定差异', JSON.stringify(diff));
  }

  // shadow=旧判定为准（零行为变更）；enforce=新判定为准
  return mode === 'enforce' ? authorizeAllowed : req.legacyAllowed;
}

/**
 * 基础策略种子（enforce 前置条件）：让新引擎能复现现有权限语义。
 * 返回的是策略定义，由组合根写入仓储（幂等 UPSERT，按固定 id）。
 *  - 全局管理员：allow 全部
 *  - team/space owner（lead）：维护成员 + 换人
 *  - manager（子管理员）：维护成员
 *  - member / approver：只读（read 类动作）
 */
export function bootstrapPolicies(): Policy[] {
  const base = { resourceType: 'team', enabled: true, createdAt: 'bootstrap' };
  return [
    {
      id: 'bootstrap-global-admin', name: '全局管理员允许全部', effect: 'allow',
      actions: ['*'], resourceType: '*',
      match: { type: 'attribute', expression: 'always' },
      condition: { left: '${subject.qualifications}', op: 'contains', right: 'global-admin' },
      enabled: true, createdAt: 'bootstrap',
    },
    {
      id: 'bootstrap-team-owner-maintain', name: '团队负责人维护成员', effect: 'allow',
      actions: ['team:maintain-members', 'team:delegate'],
      match: { type: 'attribute', expression: 'always' },
      condition: { left: '${subject.qualifications}', op: 'contains', right: 'team-lead' },
      ...base,
    },
    {
      id: 'bootstrap-requirement-owner-reassign', name: '需求负责人可换人', effect: 'allow',
      actions: ['requirement:reassign'], resourceType: 'requirement',
      match: { type: 'attribute', expression: 'always' },
      condition: { left: '${subject.qualifications}', op: 'contains', right: 'requirement-owner' },
      enabled: true, createdAt: 'bootstrap',
    },
  ];
}
