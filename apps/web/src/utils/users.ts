import type { User } from '@/services/org';

/** 用户显示名：同名（username 相同且非空）的不同来源用户加「（自建）/（钉钉）」后缀；否则原样 name。 */
export function userLabel(user: User | undefined | null, allUsers: User[]): string {
  if (!user) return '-';
  const base = user.name || user.username || user.id;
  if (!user.username) return base; // 钉钉无 username 不加后缀
  const dup = allUsers.some((x) => x.id !== user.id && x.username === user.username);
  if (!dup) return base;
  return `${base}（${user.authSource === 'dingtalk' ? '钉钉' : '自建'}）`;
}
