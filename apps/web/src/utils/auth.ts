/**
 * 当前登录用户（MVP 本地登录态，存 localStorage）。
 * 钉钉接入后替换为服务端会话。
 */
import type { User } from '@/services/org';

const USER_KEY = 'dlc_current_user';
const TOKEN_KEY = 'dlc_token';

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

export function loadToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function saveToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token);
}

export function clearToken(): void {
  localStorage.removeItem(TOKEN_KEY);
}

/** 清空会话（用户 + token）；401 拦截器与退出登录共用。 */
export function clearSession(): void {
  localStorage.removeItem(USER_KEY);
  clearToken();
}
