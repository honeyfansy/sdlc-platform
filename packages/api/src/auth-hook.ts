import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { OrgRepository, User } from '@dlc/org';
import { SessionError, verifySessionToken } from './session.js';

export type PublicUser = Omit<User, 'passwordHash'>;

declare module 'fastify' {
  interface FastifyRequest {
    currentUser: PublicUser | undefined;
  }
  // Task 2 只 decorate 了 requireAuth/requireGlobalAdmin（app.decorate），未声明实例方法类型；
  // 补上声明，否则 org-routes 里 app.requireAuth（preHandler）会 TS 报错。
  interface FastifyInstance {
    requireAuth: (request: FastifyRequest) => Promise<void>;
    requireGlobalAdmin: (request: FastifyRequest) => Promise<void>;
  }
}

export interface AuthDeps {
  org: OrgRepository;
  secret: string;
}

function stripPassword(user: User): PublicUser {
  const { passwordHash: _ph, ...safe } = user;
  return safe;
}

export function registerAuth(app: FastifyInstance, deps: AuthDeps): void {
  app.decorateRequest('currentUser', undefined);

  app.decorate('requireAuth', async (request: FastifyRequest) => {
    const header = request.headers['authorization'];
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      throw Object.assign(new Error('未登录'), { statusCode: 401 });
    }
    const token = header.slice('Bearer '.length).trim();
    let claims: { sub: string };
    try {
      claims = verifySessionToken(token, deps.secret);
    } catch (err) {
      if (err instanceof SessionError) throw Object.assign(new Error(err.message), { statusCode: 401 });
      throw Object.assign(new Error('令牌无效'), { statusCode: 401 });
    }
    const user = await deps.org.users.get(claims.sub);
    if (user === undefined || user.status !== 'active') {
      throw Object.assign(new Error('账号不存在或已停用'), { statusCode: 401 });
    }
    request.currentUser = stripPassword(user);
  });

  app.decorate('requireGlobalAdmin', async (request: FastifyRequest) => {
    await (app as never as { requireAuth: (r: FastifyRequest) => Promise<void> }).requireAuth(request);
    if (request.currentUser?.isGlobalAdmin !== true) {
      throw Object.assign(new Error('需要全局管理员权限'), { statusCode: 403 });
    }
  });
}
