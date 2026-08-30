/**
 * 当前登录用户（MVP 本地登录态，存 localStorage）。
 * 钉钉接入后替换为服务端会话。
 */
import type { User } from '@/services/org';

const USER_KEY = 'dlc_current_user';

export function loadCurrentUser(): User | null {
  try {
    const raw = localStorage.getItem(USER_KEY);
    return raw ? (JSON.parse(raw) as User) : null;
  } catch {
    return null;
  }
}

export function saveCurrentUser(user: User): void {
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}

export function clearCurrentUser(): void {
  localStorage.removeItem(USER_KEY);
}
