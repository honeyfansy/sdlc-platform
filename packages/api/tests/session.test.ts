import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { signSessionToken, verifySessionToken } from '../src/session.js';

const secret = 'test-secret-0123456789abcdef';

describe('session 令牌', () => {
  it('签发后能校验回 sub', () => {
    const token = signSessionToken('u1', secret);
    expect(verifySessionToken(token, secret).sub).toBe('u1');
  });
  it('篡改签名 → malformed', () => {
    const token = signSessionToken('u1', secret);
    const [p] = token.split('.');
    expect(() => verifySessionToken(`${p}.AAAA`, secret)).toThrowError(
      expect.objectContaining({ kind: 'malformed' }),
    );
  });
  it('过期 → expired', () => {
    const token = signSessionToken('u1', secret, -60);
    expect(() => verifySessionToken(token, secret)).toThrowError(
      expect.objectContaining({ kind: 'expired' }),
    );
  });
  it('ver 非 1 → malformed', () => {
    const p = Buffer.from(JSON.stringify({ sub: 'u1', iat: 1, exp: 9999999999, ver: 2 })).toString('base64url');
    const sig = createHmac('sha256', secret).update(p).digest('base64url');
    expect(() => verifySessionToken(`${p}.${sig}`, secret)).toThrowError(
      expect.objectContaining({ kind: 'malformed' }),
    );
  });
});
