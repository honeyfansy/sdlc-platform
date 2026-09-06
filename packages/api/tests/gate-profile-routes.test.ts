/**
 * 门禁配置单元 + 模板阶段绑定路由测试（M0/M2）。
 */
import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { User } from '@dlc/org';
import { assemble, buildApp, type ComposedRuntime } from '../src/index.js';
import { signSessionToken } from '../src/session.js';
import { authHeader } from './helpers.js';

async function harness(): Promise<{ runtime: ComposedRuntime; app: FastifyInstance; token: string }> {
  const runtime = await assemble();
  const app = await buildApp(runtime);
  const user: User = {
    id: 'gp-operator',
    username: 'gp-operator',
    name: 'gp-operator',
    authSource: 'local',
    status: 'active',
  };
  await runtime.org.users.save(user);
  const token = signSessionToken(user.id, runtime.sessionSecret);
  return { runtime, app, token };
}

describe('gate-profile 路由', () => {
  it('GET /gate-meta 返回 schema/规则/evaluatorRef 名单', async () => {
    const { app } = await harness();
    const res = await app.inject({ method: 'GET', url: '/api/v1/gate-meta' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { l1Schemas: string[]; l2Rules: string[]; l3EvaluatorRefs: string[] };
    expect(body.l2Rules).toContain('required-artifact-types');
    expect(body.l2Rules).toContain('ac-mapping-coverage');
    expect(body.l1Schemas).toContain('artifact-ref.schema.json');
  });

  it('预置种子配置单元已入库；POST 新版本 + GET 列表', async () => {
    const { app, token } = await harness();
    const list = await app.inject({ method: 'GET', url: '/api/v1/gate-profiles?id=req-standard' });
    expect(list.statusCode).toBe(200);
    expect((list.json() as unknown[]).length).toBeGreaterThanOrEqual(1);

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/gate-profiles',
      headers: authHeader(token),
      payload: {
        id: 'req-strict',
        version: 'v1.0.0',
        name: '需求严格门禁',
        scope: 'platform',
        gates: { l2: { rules: ['required-artifact-types:req-doc', 'checksum-present'] }, l3: { evaluatorRef: 'rules/l3/nfr-missing@v1', mode: 'shadow' } },
      },
    });
    expect(created.statusCode).toBe(200);
    expect((created.json() as { id: string }).id).toBe('req-strict');
  });

  it('绑定配置单元到模板阶段 → 可读回；解绑可删', async () => {
    const { app, token } = await harness();
    const put = await app.inject({
      method: 'PUT',
      url: '/api/v1/gate-profile-bindings/team%2Fx/v1.0.0/requirement',
      headers: authHeader(token),
      payload: { profileId: 'req-standard' },
    });
    expect(put.statusCode).toBe(200);
    expect((put.json() as { profileId: string }).profileId).toBe('req-standard');

    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/gate-profile-bindings?templateId=team%2Fx&templateVersion=v1.0.0',
    });
    expect(list.statusCode).toBe(200);
    expect((list.json() as unknown[]).length).toBe(1);

    const del = await app.inject({
      method: 'DELETE',
      url: '/api/v1/gate-profile-bindings/team%2Fx/v1.0.0/requirement',
      headers: authHeader(token),
    });
    expect(del.statusCode).toBe(200);
  });

  it('绑定不存在的配置单元 → 404', async () => {
    const { app, token } = await harness();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/gate-profile-bindings/team%2Fx/v1.0.0/requirement',
      headers: authHeader(token),
      payload: { profileId: 'no-such', profileVersion: 'v9' },
    });
    expect(res.statusCode).toBe(404);
  });
});
