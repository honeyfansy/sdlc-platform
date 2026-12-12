/**
 * @dlc/api — 换人 + 团队维护权限 guard（api 层权限底座，Task 4 / Task 7a）。
 *
 * 换人（POST /requirements/:id/stage-assignments/reassign）的准入判定：
 *   - 终态（done/cancelled/archived）先锁死（409），先于权限判定 —— 终态不可换人；
 *   - 通过者：全局管理员兜底 或 需求负责人 或（需求有团队时）团队负责人（lead）。
 * 团队维护（成员名单 / 子管理员委派）的准入判定：
 *   - isTeamLead / isTeamSubAdmin 判定当前用户在该团队的角色；
 *   - assertCanMaintainTeam 断言成员名单维护权（全局管理员 或 子管理员）；
 *   - assertCanDelegateSubAdmin 断言委派子管理员权（全局管理员 或 lead）。
 * 只读判定，不写库；403 = 无权。
 */
import type { OrgRepository, TeamMember, User } from '@dlc/org';
import { isGlobalAdmin } from '@dlc/org';
import { guard, bootstrapPolicies as defaultPolicies, type GuardMode } from './authorize-guard.js';

export interface PermissionContext {
  org: OrgRepository;
  currentUser: User;
  /** 阶段 #3 判定模式与策略配置（不传则用环境变量 + 默认策略） */
  shadow?: {
    policies?: Parameters<typeof guard>[0]['policies'];
    onDiff?: Parameters<typeof guard>[0]['onDecisionDiff'];
    mode?: GuardMode;
  };
}

export async function currentTeamMember(ctx: PermissionContext, teamId: string): Promise<TeamMember | undefined> {
  const members = await ctx.org.members.listByTeam(teamId);
  return members.find((m) => m.userId === ctx.currentUser.id);
}

/**
 * 阶段 4 影子对比：并行跑新判定引擎，记录与旧判定的差异，不改变行为。
 * 调用方传旧判定结果；影子模式永远返回旧结果。
 */
async function shadowCheck(
  ctx: PermissionContext,
  action: string,
  resourceType: string,
  resourceId: string,
  teamId: string | undefined,
  legacyAllowed: boolean,
  extraAttributes?: Record<string, unknown>,
): Promise<boolean> {
  // guard 始终调用（即使未配置 shadow），以便统一判定入口生效；
  // 未配置时用默认策略，模式由环境变量决定。
  return guard(
    {
      org: ctx.org,
      currentUser: ctx.currentUser,
      policies: (ctx.shadow?.policies ?? []).length > 0 ? ctx.shadow?.policies : defaultPolicies(),
      mode: ctx.shadow?.mode,
      onDecisionDiff: ctx.shadow?.onDiff,
    },
    {
      action,
      resource: {
        type: resourceType,
        id: resourceId,
        attributes: { ...(teamId === undefined ? {} : { teamId }), ...(extraAttributes ?? {}) },
      },
      legacyAllowed,
    },
  );
}

/** 换人目标的需求视图（权限判定只关心 ownerId / teamId / lifecycle）。 */
export interface ReassignableRequirement {
  id?: string;
  ownerId: string;
  teamId?: string;
  lifecycle: string;
}

export async function assertCanReassign(
  ctx: PermissionContext,
  requirement: ReassignableRequirement,
): Promise<void> {
  if (requirement.lifecycle === 'done' || requirement.lifecycle === 'cancelled' || requirement.lifecycle === 'archived') {
    throw Object.assign(new Error('需求已到终态，不可换人'), { statusCode: 409 });
  }
  let allowed = false;
  if (isGlobalAdmin(ctx.currentUser)) allowed = true;
  else if (requirement.ownerId === ctx.currentUser.id) allowed = true;
  else if (requirement.teamId !== undefined) {
    const member = await currentTeamMember(ctx, requirement.teamId);
    if (member?.role === 'lead') allowed = true;
  }

  // 业务语义资格（需求负责人）由业务侧推入，权限服务不反查业务关系
  await shadowCheck(
    ctx, 'requirement:reassign', 'requirement',
    requirement.id ?? 'requirement',
    requirement.teamId, allowed,
    { ownerId: requirement.ownerId },
  );

  if (allowed) return;
  throw Object.assign(new Error('无权换人：仅需求负责人 / 团队负责人 / 全局管理员可操作'), { statusCode: 403 });
}

/** 当前用户是否该团队负责人（role==='lead'）。 */
export async function isTeamLead(ctx: PermissionContext, teamId: string): Promise<boolean> {
  const member = await currentTeamMember(ctx, teamId);
  return member?.role === 'lead';
}

/** 当前用户是否该团队子管理员：全局管理员兜底 或（lead 隐式 / subAdmin 显式）。 */
export async function isTeamSubAdmin(ctx: PermissionContext, teamId: string): Promise<boolean> {
  if (isGlobalAdmin(ctx.currentUser)) return true;
  const member = await currentTeamMember(ctx, teamId);
  return member !== undefined && (member.role === 'lead' || member.subAdmin === true);
}

/**
 * 当前用户是否 teamId 的「父团队 lead」（二级团队分层权限：父 lead 对子团队有维护权/委派权）。
 * 取 team.parentId，若有则查父团队成员里当前用户是否 role==='lead'（只认 lead，不认 subAdmin）；
 * 无 parentId 或父团队查不到 → false。
 */
export async function isParentTeamLead(ctx: PermissionContext, teamId: string): Promise<boolean> {
  const team = await ctx.org.teams.get(teamId);
  const parentId = team?.parentId;
  if (parentId === undefined || parentId === '') return false;
  const parentMember = await currentTeamMember(ctx, parentId);
  return parentMember?.role === 'lead';
}

/**
 * 断言成员名单维护权：全局管理员兜底 或 子管理员 或 父团队 lead；无权 → 403。
 * 返回当前用户的成员记录（可能 undefined —— 全局管理员/父 lead 不在该团队时无成员记录，仅用于判定）。
 */
export async function assertCanMaintainTeam(
  ctx: PermissionContext,
  teamId: string,
): Promise<TeamMember | undefined> {
  const member = await currentTeamMember(ctx, teamId);
  const can =
    isGlobalAdmin(ctx.currentUser) ||
    (member !== undefined && (member.role === 'lead' || member.subAdmin === true)) ||
    (await isParentTeamLead(ctx, teamId));
  // 影子对比：新判定引擎并行跑，差异可观测；返回仍以旧判定为准
  await shadowCheck(ctx, 'team:maintain-members', 'team', teamId, teamId, can);

  if (!can) {
    throw Object.assign(new Error('无权维护该团队成员名单'), { statusCode: 403 });
  }
  return member;
}

/** 断言委派子管理员权：全局管理员兜底 或 团队负责人（lead）或 父团队 lead；无权 → 403。 */
export async function assertCanDelegateSubAdmin(ctx: PermissionContext, teamId: string): Promise<void> {
  if (
    !isGlobalAdmin(ctx.currentUser) &&
    !(await isTeamLead(ctx, teamId)) &&
    !(await isParentTeamLead(ctx, teamId))
  ) {
    throw Object.assign(new Error('无权委派子管理员：仅团队负责人 / 全局管理员可操作'), { statusCode: 403 });
  }
}
