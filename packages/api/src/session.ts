import { createHmac, timingSafeEqual } from 'node:crypto';

export const SESSION_TTL_SECONDS = 60 * 60 * 24; // 24h，可被 DLC_SESSION_TTL 覆盖

export interface SessionClaims {
  sub: string;
  iat: number;
  exp: number;
  ver: 1;
}

export class SessionError extends Error {
  readonly statusCode = 401;
  constructor(
    public readonly kind: 'missing' | 'malformed' | 'expired',
    message: string,
  ) {
    super(message);
    this.name = 'SessionError';
  }
}

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

function sign(payloadB64: string, secret: string): string {
  return b64url(createHmac('sha256', secret).update(payloadB64).digest());
}

export function signSessionToken(userId: string, secret: string, ttlSeconds = SESSION_TTL_SECONDS): string {
  const iat = Math.floor(Date.now() / 1000);
  const payload = { sub: userId, iat, exp: iat + ttlSeconds, ver: 1 as const };
  const payloadB64 = b64url(Buffer.from(JSON.stringify(payload), 'utf8'));
  return `${payloadB64}.${sign(payloadB64, secret)}`;
}

export function verifySessionToken(token: string, secret: string): SessionClaims {
  const [payloadB64, sig] = token.split('.');
  if (!payloadB64 || !sig) throw new SessionError('malformed', '令牌无效');
  const expected = sign(payloadB64, secret);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new SessionError('malformed', '令牌无效');
  }
  let claims: SessionClaims;
  try {
    claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as SessionClaims;
  } catch {
    throw new SessionError('malformed', '令牌无效');
  }
  if (claims.ver !== 1) throw new SessionError('malformed', '令牌无效');
  if (typeof claims.sub !== 'string' || claims.sub === '') throw new SessionError('malformed', '令牌无效');
  if (claims.exp * 1000 < Date.now() - 30_000) throw new SessionError('expired', '令牌已过期');
  return claims;
}
