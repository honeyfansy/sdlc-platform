/**
 * @dlc/api — 密码哈希（scrypt，自用户体系）。
 * 格式：salt(hex):hash(hex)，校验用 timingSafeEqual 防时序侧信道。
 */
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const KEY_LENGTH = 64;

/** 生成密码哈希（随机 salt + scrypt）。 */
export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, KEY_LENGTH).toString('hex');
  return `${salt}:${hash}`;
}

/** 校验密码与哈希是否匹配（stored 为 hashPassword 的输出）。 */
export function verifyPassword(password: string, stored: string): boolean {
  const sep = stored.indexOf(':');
  if (sep <= 0) return false;
  const salt = stored.slice(0, sep);
  const expected = Buffer.from(stored.slice(sep + 1), 'hex');
  const candidate = scryptSync(password, salt, KEY_LENGTH);
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}
