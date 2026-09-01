/**
 * @dlc/api — 换人权限 guard（api 层权限底座，Task 4）。
 *
 * 换人（POST /requirements/:id/stage-assignments/reassign）的准入判定：
 *   - 终态（done/cancelled/archived）先锁死（409），先于权限判定 —— 终态不可换人；
 *   - 通过者：全局管理员兜底 或 需求负责人 或（需求有团队时）团队负责人（lead）。
 * 只读判定，不写库；403 = 无权换人。
 */
import type { OrgRepository, TeamMember, User } from '@dlc/org';
import { isGlobalAdmin } from '@dlc/org';

export interface PermissionContext {
  org: OrgRepository;
  currentUser: User;
}

export async function currentTeamMember(ctx: PermissionContext, teamId: string): Promise<TeamMember | undefined> {
  const members = await ctx.org.members.listByTeam(teamId);
  return members.find((m) => m.userId === ctx.currentUser.id);
}

/** 换人目标的需求视图（权限判定只关心 ownerId / teamId / lifecycle）。 */
export interface ReassignableRequirement {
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
  if (isGlobalAdmin(ctx.currentUser)) return;
  if (requirement.ownerId === ctx.currentUser.id) return;
  if (requirement.teamId !== undefined) {
    const member = await currentTeamMember(ctx, requirement.teamId);
    if (member?.role === 'lead') return;
  }
  throw Object.assign(new Error('无权换人：仅需求负责人 / 团队负责人 / 全局管理员可操作'), { statusCode: 403 });
}
