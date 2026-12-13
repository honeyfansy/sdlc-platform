/**
 * ADR-014 D2：prompt 模板库的 scope 与 fork 路由（fastify.inject，无真实端口）。
 *
 * 关注点不是 CRUD，而是「团队选基线 = fork 一个版本」这条硬规则的控制面表达：
 *  - POST /prompts 可声明 scope（缺省 team），UPSERT 不丢归属与 forkedFrom
 *  - POST /prompts/:id/fork 从平台基线复制成 team 版本，记录 forkedFrom
 *  - 目标 id 冲突 / 自我复制 → 409；来源不存在 → 404
 */
import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { User } from '@dlc/org';
import { assemble, buildApp } from '../src/index.js';
import { signSessionToken } from '../src/session.js';
import { authHeader, rid } from './helpers.js';

interface Harness {
  app: FastifyInstance;
  token: string;
}

async function harness(): Promise<Harness> {
  const runtime = await assemble();
  const app = await buildApp(runtime);
  const user: User = {
    id: 'flow-operator',
    username: 'flow-operator',
    name: 'flow-operator',
    authSource: 'local',
    status: 'active',
  };
  await runtime.org.users.save(user);
  return { app, token: signSessionToken(user.id, runtime.sessionSecret) };
}

async function createPlatformTemplate(app: FastifyInstance, token: string, id = 'tpl-platform-develop') {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/prompts',
    headers: { ...authHeader(token), 'x-request-id': rid('prompt-fork') },
    payload: {
      id,
      name: '平台基线·开发',
      stageId: 'develop',
      version: 'v1.2.0',
      content: '平台骨架',
      scope: 'platform',
    },
  });
  expect(res.statusCode).toBe(200);
  return id;
}

describe('prompt 模板库 scope / fork', () => {
  it('POST /prompts 缺省 scope=team，可显式声明 platform', async () => {
    const { app, token } = await harness();
    const teamRes = await app.inject({
      method: 'POST',
      url: '/api/v1/prompts',
      headers: { ...authHeader(token), 'x-request-id': rid('prompt-fork') },
      payload: { id: 'tpl-team-a', name: 'A', stageId: 'develop', version: 'v1.0.0', content: 'x' },
    });
    expect(teamRes.statusCode).toBe(200);
    expect(teamRes.json().scope).toBe('team');

    const platformId = await createPlatformTemplate(app, token);
    const got = await app.inject({ method: 'GET', url: `/api/v1/prompts/${platformId}` });
    expect(got.json().scope).toBe('platform');
  });

  it('fork：复制成 team 版本并记录 forkedFrom，基线本身不变', async () => {
    const { app, token } = await harness();
    const platformId = await createPlatformTemplate(app, token);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/prompts/${platformId}/fork`,
      headers: { ...authHeader(token), 'x-request-id': rid('prompt-fork') },
      payload: { id: 'tpl-team-develop' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      id: 'tpl-team-develop',
      scope: 'team',
      version: 'v1.0.0',
      content: '平台骨架',
      forkedFrom: { id: platformId, version: 'v1.2.0' },
    });

    const base = await app.inject({ method: 'GET', url: `/api/v1/prompts/${platformId}` });
    expect(base.json().scope).toBe('platform');
  });

  it('fork 目标 id 冲突 → 409（不覆盖已有模板）', async () => {
    const { app, token } = await harness();
    const platformId = await createPlatformTemplate(app, token);
    await app.inject({
      method: 'POST',
      url: `/api/v1/prompts/${platformId}/fork`,
      headers: { ...authHeader(token), 'x-request-id': rid('prompt-fork') },
      payload: { id: 'tpl-team-develop' },
    });
    const again = await app.inject({
      method: 'POST',
      url: `/api/v1/prompts/${platformId}/fork`,
      headers: { ...authHeader(token), 'x-request-id': rid('prompt-fork') },
      payload: { id: 'tpl-team-develop' },
    });
    expect(again.statusCode).toBe(409);
  });

  it('fork 来源不存在 → 404', async () => {
    const { app, token } = await harness();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/prompts/nope/fork',
      headers: { ...authHeader(token), 'x-request-id': rid('prompt-fork') },
      payload: { id: 'tpl-team-x' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('UPSERT 不丢归属与 fork 来源', async () => {
    const { app, token } = await harness();
    const platformId = await createPlatformTemplate(app, token);
    await app.inject({
      method: 'POST',
      url: `/api/v1/prompts/${platformId}/fork`,
      headers: { ...authHeader(token), 'x-request-id': rid('prompt-fork') },
      payload: { id: 'tpl-team-develop' },
    });
    const updated = await app.inject({
      method: 'POST',
      url: '/api/v1/prompts',
      headers: { ...authHeader(token), 'x-request-id': rid('prompt-fork') },
      payload: {
        id: 'tpl-team-develop',
        name: '改过的名字',
        stageId: 'develop',
        version: 'v1.1.0',
        content: '团队改写',
      },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({
      scope: 'team',
      version: 'v1.1.0',
      forkedFrom: { id: platformId, version: 'v1.2.0' },
    });
  });
});