/**
 * ADR-015 P0：取消阶段 / 放弃整条的控制面入口（fastify.inject，无真实端口）。
 *
 * 内存引擎没有「在飞 activity」，所以这里验证的是**控制面契约**：
 *  - 路由存在、鉴权与 requestId 防线生效、参数校验生效；
 *  - 落态语义与 workflow 同构（USER_CANCELED / PIPELINE_ABORTED / pipeline.aborted）。
 * 真实的「停掉在飞执行体」由 worker 集成测试与侧车测试覆盖。
 */
import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { StageResult } from '@dlc/contracts';
import type { User } from '@dlc/org';
import { assemble, buildApp, MockToolExecutor, type ComposedRuntime } from '../src/index.js';
import { signSessionToken } from '../src/session.js';
import { authHeader, rid } from './helpers.js';

interface Harness {
  runtime: ComposedRuntime;
  app: FastifyInstance;
  tool: MockToolExecutor;
  token: string;
}

async function harness(stageResults: Record<string, StageResult> = {}): Promise<Harness> {
  const tool = new MockToolExecutor(stageResults);
  const runtime = await assemble({ toolExecutor: tool });
  const app = await buildApp(runtime);
  const user: User = {
    id: 'flow-operator',
    username: 'flow-operator',
    name: 'flow-operator',
    authSource: 'local',
    status: 'active',
  };
  await runtime.org.users.save(user);
  const token = signSessionToken(user.id, runtime.sessionSecret);
  return { runtime, app, tool, token };
}

function startProject(app: FastifyInstance, token: string, projectId: string) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/projects/${projectId}/start`,
    headers: authHeader(token),
  });
}

function getPipeline(app: FastifyInstance, projectId: string) {
  return app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/pipeline` });
}

describe('POST /api/v1/stages/:stageId/cancel', () => {
  it('needs-review 阶段可取消：落 failed + USER_CANCELED，带 canceledBy 与原因', async () => {
    const { app, token } = await harness();
    await startProject(app, token, 'demo-cancel');

    // 默认 humanGate：首阶段执行成功后挂 needs-review 等人裁决
    let pipeline = (await getPipeline(app, 'demo-cancel')).json();
    const stageId = Object.keys(pipeline.stages)[0]!;
    expect(pipeline.stages[stageId]?.status).toBe('needs-review');

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/stages/${stageId}/cancel`,
      headers: authHeader(token),
      payload: {
        requestId: rid('c'),
        projectId: 'demo-cancel',
        stageId,
        by: 'user',
        reason: '方向不对，止损',
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });

    pipeline = (await getPipeline(app, 'demo-cancel')).json();
    expect(pipeline.stages[stageId]?.status).toBe('failed');
    expect(pipeline.stages[stageId]?.failure?.code).toBe('USER_CANCELED');
    expect(pipeline.stages[stageId]?.failure?.canceledBy).toBe('user');
    expect(pipeline.stages[stageId]?.failure?.reason).toBe('方向不对，止损');
  });

  it('缺 requestId → 400；requestId 非 hex → 422（AT-5 防线未被绕过）', async () => {
    const { app, token } = await harness();
    await startProject(app, token, 'demo-cancel-2');
    const pipeline = (await getPipeline(app, 'demo-cancel-2')).json();
    const stageId = Object.keys(pipeline.stages)[0]!;

    const missing = await app.inject({
      method: 'POST',
      url: `/api/v1/stages/${stageId}/cancel`,
      headers: authHeader(token),
      payload: { projectId: 'demo-cancel-2', stageId },
    });
    expect(missing.statusCode).toBe(400);

    const bad = await app.inject({
      method: 'POST',
      url: `/api/v1/stages/${stageId}/cancel`,
      headers: authHeader(token),
      payload: { requestId: 'not-a-hex', projectId: 'demo-cancel-2', stageId },
    });
    expect(bad.statusCode).toBe(422);
  });
});

describe('POST /api/v1/pipeline/abort', () => {
  it('放弃整条：未终态阶段全收口，pipeline.aborted 留痕', async () => {
    const { app, token } = await harness();
    await startProject(app, token, 'demo-abort');

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/pipeline/abort',
      headers: authHeader(token),
      payload: {
        requestId: rid('a'),
        projectId: 'demo-abort',
        by: 'user',
        reason: '需求取消',
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });

    const pipeline = (await getPipeline(app, 'demo-abort')).json();
    expect(pipeline.aborted?.by).toBe('user');
    expect(pipeline.aborted?.reason).toBe('需求取消');
    for (const stage of Object.values(pipeline.stages) as Array<{
      status: string;
      failure?: { code?: string };
    }>) {
      expect(stage.status).toBe('failed');
      expect(['USER_CANCELED', 'PIPELINE_ABORTED']).toContain(stage.failure?.code);
    }
  });

  it('缺 by → 400（枚举必填，避免放弃动作来源不明）', async () => {
    const { app, token } = await harness();
    await startProject(app, token, 'demo-abort-2');

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/pipeline/abort',
      headers: authHeader(token),
      payload: { requestId: rid('a'), projectId: 'demo-abort-2' },
    });
    expect(res.statusCode).toBe(400);
  });
});