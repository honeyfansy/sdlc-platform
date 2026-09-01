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
