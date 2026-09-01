/**
 * 前端权限底座（Task 6）：换人 UI 的显隐/禁用判定，后端 403/409 兜底。
 *
 * 与后端 @dlc/api permissions.ts 的 assertCanReassign 保持一致：
 *   - 终态（done/cancelled/archived）先锁死；
 *   - 通过者：全局管理员 或 需求负责人 或（需求有团队时）该团队 lead。
 */
import type { TeamMember, User } from '@/services/org';

/** 全局管理员标记（requireGlobalAdmin 依据）。 */
export function isGlobalAdmin(user?: Pick<User, 'isGlobalAdmin'> | null): boolean {
  return user?.isGlobalAdmin === true;
}

/** 换人目标的需求视图（权限判定只关心 ownerId / teamId）。 */
export interface ReassignableRequirement {
  ownerId: string;
  teamId?: string;
}

/** 是否可对某需求发起换人（不包含终态判断，终态由调用方叠加禁用）。 */
export function canReassign(
  req: ReassignableRequirement,
  currentUser: Pick<User, 'id' | 'isGlobalAdmin'> | null,
  teamMembers: Pick<TeamMember, 'userId' | 'role'>[],
): boolean {
  if (!currentUser) return false;
  if (isGlobalAdmin(currentUser)) return true;
  if (req.ownerId === currentUser.id) return true;
  if (req.teamId) return teamMembers.some((m) => m.userId === currentUser.id && m.role === 'lead');
  return false;
}

/**
 * 是否可维护某团队成员名单（Task 7b）：全局管理员 或 我是该团队 lead / subAdmin。
 * 与后端 assertCanMaintainTeam 对齐（全局管理员兜底 + lead 隐式 / subAdmin 显式）。
 */
export function canManageTeam(
  currentUser: Pick<User, 'id' | 'isGlobalAdmin'> | null,
  teamMembers: Pick<TeamMember, 'userId' | 'role' | 'subAdmin'>[],
): boolean {
  if (!currentUser) return false;
  if (isGlobalAdmin(currentUser)) return true;
  const m = teamMembers.find((x) => x.userId === currentUser.id);
  return m !== undefined && (m.role === 'lead' || m.subAdmin === true);
}

/**
 * 是否可委派/回收子管理员（Task 7b）：全局管理员 或 我是该团队 lead。
 * 与后端 assertCanDelegateSubAdmin 对齐（subAdmin 委派仅 lead/全局管理员，403 兜底）。
 */
export function canDelegateSubAdmin(
  currentUser: Pick<User, 'id' | 'isGlobalAdmin'> | null,
  teamMembers: Pick<TeamMember, 'userId' | 'role'>[],
): boolean {
  if (!currentUser) return false;
  if (isGlobalAdmin(currentUser)) return true;
  return teamMembers.some((m) => m.userId === currentUser.id && m.role === 'lead');
}
