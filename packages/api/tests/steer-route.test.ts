/**
 * ADR-015 P2：运行中人工插话（steer）控制面入口。
 * 只验证控制面契约：仅登录人类可调、参数校验、内存引擎未实现时 501（明确失败不静默）。
 * 真实「取消在飞 + epoch+1 重投 + steerMessages 下发」由 worker workflow-steer 集成测试覆盖。
 */
import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { User } from '@dlc/org';
import { assemble, buildApp, type ComposedRuntime } from '../src/index.js';
import { signSessionToken } from '../src/session.js';
import { authHeader, rid } from './helpers.js';

async function harness(): Promise<{ app: FastifyInstance; token: string }> {
  const runtime: ComposedRuntime = await assemble();
  const app = await buildApp(runtime);
  const user: User = {
    id: 'steer-human',
    username: 'alice',
    name: 'alice',
    authSource: 'local',
    status: 'active',
  };
  await runtime.org.users.save(user);
  return { app, token: signSessionToken(user.id, runtime.sessionSecret) };
}

describe('POST /api/v1/stages/:stageId/steer', () => {
  it('未登录 → 401（仅人类会话可写入）', async () => {
    const { app } = await harness();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/stages/prepare/steer',
      payload: { requestId: rid('s'), projectId: 'p1', text: '改用方案 B' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('缺 text → 400；requestId 非 hex → 422', async () => {
    const { app, token } = await harness();
    const missing = await app.inject({
      method: 'POST',
      url: '/api/v1/stages/prepare/steer',
      headers: authHeader(token),
      payload: { requestId: rid('s'), projectId: 'p1' },
    });
    expect(missing.statusCode).toBe(400);
    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/stages/prepare/steer',
      headers: authHeader(token),
      payload: { requestId: 'not-a-hex', projectId: 'p1', text: '改用方案 B' },
    });
    expect(bad.statusCode).toBe(422);
  });

  it('内存引擎未实现 steer → 501（明确失败，不静默）', async () => {
    const { app, token } = await harness();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/stages/prepare/steer',
      headers: authHeader(token),
      payload: { requestId: rid('s'), projectId: 'p1', text: '改用方案 B' },
    });
    expect(res.statusCode).toBe(501);
    expect(JSON.stringify(res.json())).toContain('不支持运行中 steer');
  });
});
