import type { TeamMember, User } from './types.js';

/** 全局管理员：平台超管，跨所有团队兜底。 */
export function isGlobalAdmin(user: User | undefined): boolean {
  return user?.isGlobalAdmin === true;
}

/** 团队负责人（lead）。 */
export function isTeamLead(member: TeamMember | undefined): boolean {
  return member?.role === 'lead';
}

/** 团队子管理员：lead 隐式，或 lead 显式委派 subAdmin。 */
export function isTeamSubAdmin(member: TeamMember | undefined): boolean {
  return member !== undefined && (member.role === 'lead' || member.subAdmin === true);
}

/** 本团队成员名单维护权：全局管理员兜底 或 子管理员。 */
export function canMaintainTeam(user: User | undefined, member: TeamMember | undefined): boolean {
  return isGlobalAdmin(user) || isTeamSubAdmin(member);
}
