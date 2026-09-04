/**
 * @dlc/api 自建/钉钉同名用户共存测试（fastify.inject，无真实端口）。
 * 用户名唯一性 = 「用户名 + 登录来源」：自建 fansy.li（auth_source='local'）与钉钉
 * fansy.li（auth_source='dingtalk'，email 前缀派生）可并存；
 * 注册冲突判定 / 用户名密码登录都只落在本地账号上，不误匹配钉钉同名用户。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { User } from '@dlc/org';
import { assemble, buildApp, MockToolExecutor, type ComposedRuntime } from '../src/index.js';

/** 直接往仓储注入一个钉钉账号（模拟钉钉登录/同步按 email 前缀派生 username）。 */
function makeDingtalkUser(id: string, name: string, email: string): User {
  return {
    id,
    username: email.split('@')[0],
    dingtalkUnionId: `union-${id}`,
    name,
    authSource: 'dingtalk',
    status: 'active',
  };
}

describe('自建/钉钉同名用户共存', () => {
  let app: FastifyInstance;
  let runtime: ComposedRuntime;

  beforeAll(async () => {
    runtime = await assemble({ toolExecutor: new MockToolExecutor() });
    app = await buildApp(runtime);
  });

  afterAll(async () => {
    await app.close();
  });

  it('钉钉 fansy.li 已存在时，仍可注册自建 fansy.li（只判本地冲突）', async () => {
    await runtime.org.users.save(makeDingtalkUser('dt-fansy', '钉钉粉丝', 'fansy.li@pkfare.com'));

    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { username: 'fansy.li', password: 'secret123', name: '本地粉丝' },
    });
    expect(reg.statusCode).toBe(200);
    const body = reg.json() as { user: { id: string; username: string; authSource: string } };
    expect(body.user.username).toBe('fansy.li');
    expect(body.user.authSource).toBe('local');
    expect(body.user.id).not.toBe('dt-fansy');

    // 本地唯一性仍生效：同 local 用户名重复注册 → 409
    const dup = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { username: 'fansy.li', password: 'secret123', name: '重复注册' },
    });
    expect(dup.statusCode).toBe(409);
  });

  it('用户名密码登录只命中本地账号（不误匹配钉钉同名）', async () => {
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'fansy.li', password: 'secret123' },
    });
    expect(login.statusCode).toBe(200);
    const body = login.json() as { user: { id: string; authSource: string }; token: string };
    expect(body.user.authSource).toBe('local');
    // 钉钉同名账号也有 username（email 前缀派生），仓储里两个 fansy.li 并存
    const both = await runtime.org.users.list();
    const fansies = both.filter((u) => u.username === 'fansy.li');
    expect(fansies.map((u) => u.authSource).sort()).toEqual(['dingtalk', 'local']);
  });
});
