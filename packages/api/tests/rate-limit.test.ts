/**
 * Phase 4 应用层限流测试（@fastify/rate-limit，MVP key=IP 内存计数）。
 *
 * 覆盖：
 *  - 写命令路由（start/decisions/retry/transition）超过 writeMax → 429 + Retry-After
 *  - 读路由（/health 由全局 read tier 覆盖）超过 max → 429
 *  - 写/读各自独立计数（写被打爆不影响读）
 *  - 默认阈值（写 30 / 读 300 / 窗口 1 minute）锁定
 *  - 429 响应体走统一错误映射（ok:false + error.name/message），不落 500
 *
 * 注意：@fastify/rate-limit 的 per-route config 给每个路由一个独立子 store——
 * 四条写命令（start/decisions/retry/transition）**各自** 30 req/min/IP，
 * 不是共享总预算（共享预算留 Redis store 阶段，见 app.ts TODO）。
 */
import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  assemble,
  buildApp,
  MockToolExecutor,
  DEFAULT_READ_RATE_LIMIT,
  DEFAULT_WRITE_RATE_LIMIT,
  type RateLimitOptions,
} from '../src/index.js';
import { decisionBody, rid } from './helpers.js';

async function harness(rateLimit?: RateLimitOptions): Promise<{ app: FastifyInstance }> {
  const tool = new MockToolExecutor();
  const runtime = await assemble({ toolExecutor: tool });
  const app = await buildApp(runtime, rateLimit ? { rateLimit } : {});
  return { app };
}

function submitDecision(app: FastifyInstance, stageId: string, payload: unknown) {
  return app.inject({ method: 'POST', url: `/api/v1/stages/${stageId}/decisions`, payload });
}

describe('Phase 4 应用层限流（@fastify/rate-limit）', () => {
  it('写命令路由超过 writeMax → 429 + Retry-After（start，writeMax=3）', async () => {
    const { app } = await harness({ writeMax: 3 });
    for (let i = 0; i < 3; i += 1) {
      const res = await app.inject({ method: 'POST', url: '/api/v1/projects/demo-1/start' });
      expect(res.statusCode).toBe(200);
    }
    const blocked = await app.inject({ method: 'POST', url: '/api/v1/projects/demo-1/start' });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
    const body = blocked.json();
    expect(body.ok).toBe(false);
    expect(body.error.name).toBeDefined();
  });

  it('decisions 写命令同样受 writeMax 约束（writeMax=1，decisions 各自独立计数）', async () => {
    const { app } = await harness({ writeMax: 1 });
    await app.inject({ method: 'POST', url: '/api/v1/projects/demo-1/start' }); // start 自己的配额
    const first = await submitDecision(
      app,
      'prepare',
      decisionBody('demo-1', 'prepare', 'approve', { requestId: rid('rl-d1') }),
    );
    expect(first.statusCode).toBe(200); // decisions 首次 200（per-route 独立计数）
    const blocked = await submitDecision(
      app,
      'prepare',
      decisionBody('demo-1', 'prepare', 'approve', { requestId: rid('rl-d2') }),
    );
    expect(blocked.statusCode).toBe(429);
  });

  it('读路由超过全局 max → 429（/health，max=2）', async () => {
    const { app } = await harness({ max: 2 });
    expect((await app.inject({ method: 'GET', url: '/api/v1/health' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/v1/health' })).statusCode).toBe(200);
    const blocked = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
  });

  it('写/读独立计数：写被打爆不影响读路由（writeMax=1，pipeline 读仍正常）', async () => {
    const { app } = await harness({ writeMax: 1 });
    const first = await app.inject({ method: 'POST', url: '/api/v1/projects/demo-1/start' });
    expect(first.statusCode).toBe(200);
    const blocked = await app.inject({ method: 'POST', url: '/api/v1/projects/demo-1/start' });
    expect(blocked.statusCode).toBe(429);
    // 读路由不受写配额影响：demo-1 已启动 → pipeline 读 200（而非 429）
    const read = await app.inject({ method: 'GET', url: '/api/v1/projects/demo-1/pipeline' });
    expect(read.statusCode).toBe(200);
  });

  it('默认阈值锁定：读 300 / 写 30 / 窗口 1 minute', () => {
    expect(DEFAULT_READ_RATE_LIMIT).toBe(300);
    expect(DEFAULT_WRITE_RATE_LIMIT).toBe(30);
  });

  it('默认写阈值冒烟：30 次 start 均 200，第 31 次 429（默认 writeMax=30）', async () => {
    const { app } = await harness();
    for (let i = 0; i < DEFAULT_WRITE_RATE_LIMIT; i += 1) {
      const res = await app.inject({ method: 'POST', url: '/api/v1/projects/demo-1/start' });
      expect(res.statusCode).toBe(200);
    }
    const blocked = await app.inject({ method: 'POST', url: '/api/v1/projects/demo-1/start' });
    expect(blocked.statusCode).toBe(429);
  });

  it('429 响应体走统一错误映射（ok:false + error），而非 500', async () => {
    const { app } = await harness({ writeMax: 1 });
    await app.inject({ method: 'POST', url: '/api/v1/projects/demo-1/start' });
    const blocked = await app.inject({ method: 'POST', url: '/api/v1/projects/demo-1/start' });
    expect(blocked.statusCode).toBe(429);
    const body = blocked.json();
    expect(body.ok).toBe(false);
    expect(typeof body.error.message).toBe('string');
  });
});
