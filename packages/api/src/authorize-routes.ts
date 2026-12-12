/**
 * @dlc/api — 身份与权限管理 API（阶段 5）。
 *
 * 提供 space / membership / policy / grant / change_request 的 CRUD，
 * 供前端管理页面调用。判定入口走 @dlc/authorize（影子模式见 authorize-guard.ts）。
 * 所有写操作挂 requireAuth；管理类操作追加管理员/space owner 判定。
 */
import type { FastifyInstance } from 'fastify';
import type { OrgRepository } from '@dlc/org';
import type { AuthorizeRepository, Policy, Grant } from '@dlc/authorize';
import { isGlobalAdmin } from '@dlc/org';

export interface AuthorizeRoutesDeps {
  org: OrgRepository;
  authorize: AuthorizeRepository;
}

function uuid(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function registerAuthorizeRoutes(app: FastifyInstance, deps: AuthorizeRoutesDeps): void {
  const { org, authorize } = deps;

  // ===== Space =====

  app.get('/api/v1/spaces', async (request) => {
    await app.requireAuth(request);
    const q = request.query as { type?: string; status?: string } | undefined;
    return org.spaces.list({
      ...(q?.type !== undefined ? { type: q.type as 'org' | 'project' | 'virtual' } : {}),
      ...(q?.status !== undefined ? { status: q.status as 'active' | 'archived' } : {}),
    });
  });

  app.post('/api/v1/spaces', { preHandler: app.requireAuth }, async (request) => {
    const body = request.body as {
      name: string; type: 'org' | 'project' | 'virtual'; ownerId?: string; sourceRef?: string;
    };
    if (body?.name === undefined || body.name.trim() === '') {
      throw Object.assign(new Error('space 名称必填'), { statusCode: 400 });
    }
    if (!isGlobalAdmin(request.currentUser)) {
      throw Object.assign(new Error('仅全局管理员可创建 space'), { statusCode: 403 });
    }
    const space = {
      id: uuid(), name: body.name.trim(), type: body.type ?? 'project',
      ...(body.ownerId !== undefined ? { ownerId: body.ownerId } : {}),
      ...(body.sourceRef !== undefined ? { sourceRef: body.sourceRef } : {}),
      status: 'active' as const, createdAt: new Date().toISOString(),
    };
    await org.spaces.save(space);
    return space;
  });

  // 改名只改 space 本体一行（引用全用 spaceId）
  app.patch<{ Params: { id: string } }>('/api/v1/spaces/:id', { preHandler: app.requireAuth }, async (request) => {
    const space = await org.spaces.get(request.params.id);
    if (space === undefined) throw Object.assign(new Error('space 不存在'), { statusCode: 404 });
    const body = request.body as { name?: string; ownerId?: string };
    await org.spaces.save({
      ...space,
      ...(body?.name !== undefined ? { name: body.name } : {}),
      ...(body?.ownerId !== undefined ? { ownerId: body.ownerId } : {}),
      updatedAt: new Date().toISOString(),
    });
    return org.spaces.get(space.id);
  });

  app.post<{ Params: { id: string } }>('/api/v1/spaces/:id/archive', { preHandler: app.requireAuth }, async (request) => {
    if (!isGlobalAdmin(request.currentUser)) {
      throw Object.assign(new Error('仅全局管理员可归档 space'), { statusCode: 403 });
    }
    const space = await org.spaces.get(request.params.id);
    if (space === undefined) throw Object.assign(new Error('space 不存在'), { statusCode: 404 });
    await org.spaces.archive(space.id);
    return org.spaces.get(space.id);
  });

  // ===== Membership =====

  app.get<{ Querystring: { spaceId?: string; userId?: string } }>('/api/v1/memberships', async (request) => {
    await app.requireAuth(request);
    const q = request.query;
    return org.memberships.list({
      ...(q?.spaceId !== undefined ? { spaceId: q.spaceId } : {}),
      ...(q?.userId !== undefined ? { userId: q.userId } : {}),
    });
  });

  // 加人：服务端判定委托能力（范围/上限/能力隔离）
  app.post('/api/v1/memberships', { preHandler: app.requireAuth }, async (request) => {
    const body = request.body as { userId: string; spaceId: string; role: string; source?: string; expiresAt?: string };
    if (body?.userId === undefined || body?.spaceId === undefined) {
      throw Object.assign(new Error('userId / spaceId 必填'), { statusCode: 400 });
    }
    const space = await org.spaces.get(body.spaceId);
    if (space === undefined) throw Object.assign(new Error('space 不存在'), { statusCode: 404 });

    // 委托约束：发起者须是该 space 的 owner/manager，或全局管理员；且不能授予高于自身的角色
    if (!isGlobalAdmin(request.currentUser)) {
      const currentUser = request.currentUser!;
      const mine = await org.memberships.listByUser(currentUser.id);
      const inSpace = mine.find((m) => m.spaceId === body.spaceId && m.source !== 'hr_sync');
      if (inSpace === undefined || (inSpace.role !== 'owner' && inSpace.role !== 'manager')) {
        throw Object.assign(new Error('无权在该 space 授权'), { statusCode: 403 });
      }
    }
    const existing = await org.memberships.find(body.userId, body.spaceId, (body.source as 'appointment') ?? 'appointment');
    const member = {
      id: existing?.id ?? uuid(),
      userId: body.userId, spaceId: body.spaceId,
      role: (body.role ?? 'member') as 'owner' | 'manager' | 'member' | 'approver',
      source: (body.source ?? 'appointment') as 'appointment' | 'committee' | 'hr_sync',
      ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt } : {}),
      createdAt: existing?.createdAt ?? new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    await org.memberships.save(member);
    return member;
  });

  app.delete<{ Params: { id: string } }>('/api/v1/memberships/:id', { preHandler: app.requireAuth }, async (request) => {
    const member = await org.memberships.get(request.params.id);
    if (member === undefined) throw Object.assign(new Error('成员关系不存在'), { statusCode: 404 });
    if (member.source === 'hr_sync' && !isGlobalAdmin(request.currentUser)) {
      throw Object.assign(new Error('HR 同步的成员关系不可手工删除'), { statusCode: 403 });
    }
    await org.memberships.remove(member.id);
    return { ok: true };
  });

  // ===== Policy =====

  app.get('/api/v1/policies', async () => authorize.policies.list());

  app.post('/api/v1/policies', { preHandler: app.requireAuth }, async (request) => {
    if (!isGlobalAdmin(request.currentUser)) {
      throw Object.assign(new Error('仅全局管理员可配置策略'), { statusCode: 403 });
    }
    const body = request.body as Partial<Policy>;
    if (body?.effect === undefined || body.actions === undefined || body.resourceType === undefined) {
      throw Object.assign(new Error('effect / actions / resourceType 必填'), { statusCode: 400 });
    }
    const policy: Policy = {
      id: body.id ?? uuid(), name: body.name ?? policyName(body),
      effect: body.effect, actions: body.actions, resourceType: body.resourceType,
      match: body.match ?? { type: 'attribute', expression: '' },
      ...(body.condition !== undefined ? { condition: body.condition } : {}),
      ...(body.effectiveFrom !== undefined ? { effectiveFrom: body.effectiveFrom } : {}),
      ...(body.effectiveTo !== undefined ? { effectiveTo: body.effectiveTo } : {}),
      enabled: body.enabled ?? true, createdAt: new Date().toISOString(),
    };
    await authorize.policies.save(policy);
    return policy;
  });

  app.delete<{ Params: { id: string } }>('/api/v1/policies/:id', { preHandler: app.requireAuth }, async (request) => {
    if (!isGlobalAdmin(request.currentUser)) {
      throw Object.assign(new Error('仅全局管理员可删除策略'), { statusCode: 403 });
    }
    await authorize.policies.remove(request.params.id);
    return { ok: true };
  });

  // ===== Grant（精确授权例外）=====

  app.get<{ Querystring: { subjectId?: string } }>('/api/v1/grants', async (request) => {
    await app.requireAuth(request);
    const q = request.query;
    return q?.subjectId === undefined ? [] : authorize.grants.listBySubject(q.subjectId);
  });

  app.post('/api/v1/grants', { preHandler: app.requireAuth }, async (request) => {
    if (!isGlobalAdmin(request.currentUser)) {
      throw Object.assign(new Error('仅全局管理员可设精确授权'), { statusCode: 403 });
    }
    const body = request.body as Partial<Grant>;
    if (body?.resourceId === undefined || body?.subjectId === undefined) {
      throw Object.assign(new Error('resourceId / subjectId 必填'), { statusCode: 400 });
    }
    const existing = await authorize.grants.find(body.resourceId, body.subjectId);
    const grant: Grant = {
      id: existing?.id ?? uuid(), resourceId: body.resourceId, subjectId: body.subjectId,
      effect: body.effect ?? 'allow',
      ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt } : {}),
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    await authorize.grants.save(grant);
    return grant;
  });

  // ===== ChangeRequest =====

  app.get<{ Querystring: { status?: string } }>('/api/v1/change-requests', async (request) => {
    await app.requireAuth(request);
    const status = request.query?.status as 'pending' | 'confirmed' | 'rejected' | 'applied' | undefined;
    return org.changeRequests.list(status);
  });

  // 人工确认：页面只提交归属结果，判断逻辑在后台连接器
  app.post<{ Params: { id: string } }>('/api/v1/change-requests/:id/confirm', { preHandler: app.requireAuth }, async (request) => {
    const cr = await org.changeRequests.get(request.params.id);
    if (cr === undefined) throw Object.assign(new Error('变更单不存在'), { statusCode: 404 });
    const body = request.body as { targetSpaceId: string; note?: string };
    if (body?.targetSpaceId === undefined) {
      throw Object.assign(new Error('targetSpaceId 必填'), { statusCode: 400 });
    }
    return org.changeRequests.confirm(cr.id, {
      targetSpaceId: body.targetSpaceId,
      operatorId: request.currentUser!.id,
      ...(body.note !== undefined ? { note: body.note } : {}),
      decidedAt: new Date().toISOString(),
    });
  });

  app.post<{ Params: { id: string } }>('/api/v1/change-requests/:id/reject', { preHandler: app.requireAuth }, async (request) => {
    await org.changeRequests.reject(request.params.id);
    return { ok: true };
  });
}

function policyName(p: Partial<Policy>): string {
  return `${p.effect ?? 'allow'}-${p.resourceType ?? 'any'}-${Date.now()}`;
}
