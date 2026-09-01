/**
 * @dlc/api Fastify 控制面 HTTP 测试（fastify.inject，无真实端口）。
 *
 * 覆盖（B3 验收 1）：
 *  - health / running / start→getPipeline 往返 / 二次 start alreadyRunning
 *  - submitDecision（approve/reject/request-changes）+ AT-5 幂等
 *  - retryStage（failed → 显式重跑 attempts+1）
 *  - artifacts put/resolve / 未启动项目 404 / 产物 404
 *  - AT-6 业务状态一律 200（FAILED / GATE_BLOCKED / NEEDS_REVIEW / 真实 GateChain L2 拦截）
 *  - schema 校验失败 400 / AT-5 requestId 非法 422 / 状态守卫冲突 409
 *
 * 写命令（start/decisions/retry/transition/artifacts）已挂 requireAuth（C1），
 * 故所有写请求均带 `Authorization: Bearer <token>`（registerUser 返回 {id,token}）。
 */
import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { StageResult } from '@dlc/contracts';
import type { User } from '@dlc/org';
import { assemble, buildApp, MockToolExecutor, type ComposedRuntime } from '../src/index.js';
import { signSessionToken } from '../src/session.js';
import {
  authHeader,
  decisionBody,
  failedResult,
  gateBlockedResult,
  makeArtifactRef,
  rid,
  sha256,
} from './helpers.js';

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
  // 直接仓储建用户 + 签名 token 造登录态（flow 写命令已挂 requireAuth，C1）；
  // 不走 /auth/register，避免污染 http-metrics 的业务请求计数断言。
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

function submitDecision(app: FastifyInstance, token: string, stageId: string, payload: unknown) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/stages/${stageId}/decisions`,
    payload,
    headers: authHeader(token),
  });
}

describe('GET /api/v1/health', () => {
  it('200 {ok:true, service:@dlc/api}', async () => {
    const { app } = await harness();
    const res = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, service: '@dlc/api' });
  });
});

describe('GET /api/v1/metrics/http（Phase 3 弹性伸缩采集）', () => {
  it('200：暴露 QPS/in-flight/按路由计数；health 与 metrics 自身不计入业务 QPS', async () => {
    const { app } = await harness();
    // 健康检查与指标端点自身请求不应计入业务 QPS（避免 HPA 自反馈）
    await app.inject({ method: 'GET', url: '/api/v1/health' });
    const res = await app.inject({ method: 'GET', url: '/api/v1/metrics/http' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(typeof body.qps1m).toBe('number');
    expect(body.inFlight).toBe(0);
    expect(body.peakInFlight).toBe(0);
    expect(body.totalRequests).toBe(0);
    expect(body.byRoute).toEqual({});
  });

  it('业务请求计入统计（按路由模板聚合）', async () => {
    const { app, token } = await harness();
    await app.inject({ method: 'GET', url: '/api/v1/health' }); // 不计入
    await startProject(app, token, 'demo-1'); // POST /api/v1/projects/:projectId/start
    const res = await app.inject({ method: 'GET', url: '/api/v1/metrics/http' });
    const body = res.json();
    expect(body.totalRequests).toBe(1);
    expect(body.byRoute['/api/v1/projects/:projectId/start']?.count).toBe(1);
    expect(body.byRoute['/api/v1/projects/:projectId/start']?.avgMs).toBeGreaterThanOrEqual(0);
  });

  it('in-flight 峰值随并发请求累计（峰值>0 即证明 hook 计数生效）', async () => {
    const { app, token } = await harness();
    await startProject(app, token, 'demo-1');
    await app.inject({ method: 'GET', url: '/api/v1/projects/demo-1/pipeline' });
    const res = await app.inject({ method: 'GET', url: '/api/v1/metrics/http' });
    const body = res.json();
    expect(body.totalRequests).toBe(2);
    expect(body.peakInFlight).toBeGreaterThanOrEqual(1);
    expect(body.byRoute['/api/v1/projects/:projectId/pipeline']?.count).toBe(1);
  });
});

describe('start → getPipeline 往返（pipeline.json 单真相）', () => {
  it('start 返回 workflowId；pipeline 反映运行时状态（prepare 挂起人工）', async () => {
    const { app, token } = await harness();
    const startRes = await startProject(app, token, 'demo-1');
    expect(startRes.statusCode).toBe(200);
    expect(startRes.json()).toEqual({ workflowId: 'dlc:demo-1', alreadyRunning: false });

    const pipeRes = await getPipeline(app, 'demo-1');
    expect(pipeRes.statusCode).toBe(200);
    const pipeline = pipeRes.json();
    expect(pipeline.projectId).toBe('demo-1');
    expect(pipeline.templateRef).toEqual({ id: 'dlc/default-flow', version: 'v1.0.0' });
    // 阶段库默认 humanGate.enabled=true → SUCCESS 后挂起人工确认（HITL 接线生效）
    expect(pipeline.stages['prepare']?.status).toBe('needs-review');
    expect(pipeline.stages['requirement']?.status).toBe('pending');
  });

  it('GET running：start 前 false / start 后 true', async () => {
    const { app, token } = await harness();
    const before = await app.inject({ method: 'GET', url: '/api/v1/projects/demo-1/running' });
    expect(before.statusCode).toBe(200);
    expect(before.json()).toEqual({ running: false });

    await startProject(app, token, 'demo-1');
    const after = await app.inject({ method: 'GET', url: '/api/v1/projects/demo-1/running' });
    expect(after.statusCode).toBe(200);
    expect(after.json()).toEqual({ running: true });
  });

  it('未启动项目 pipeline → 404（WorkflowNotFoundError）', async () => {
    const { app } = await harness();
    const res = await getPipeline(app, 'ghost');
    expect(res.statusCode).toBe(404);
    const body = res.json();
    expect(body.ok).toBe(false);
    expect(body.error.name).toBe('WorkflowNotFoundError');
  });
});

describe('POST /api/v1/projects/:projectId/start', () => {
  it('二次 start → alreadyRunning=true（REJECT_DUPLICATE 防双跑），不报错', async () => {
    const { app, token } = await harness();
    const first = await startProject(app, token, 'demo-1');
    expect(first.json().alreadyRunning).toBe(false);

    const second = await startProject(app, token, 'demo-1');
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ workflowId: 'dlc:demo-1', alreadyRunning: true });
  });
});

describe('POST /api/v1/stages/:stageId/decisions', () => {
  it('approve → 阶段放行 done', async () => {
    const { app, token } = await harness();
    await startProject(app, token, 'demo-1');

    const res = await submitDecision(app, token, 'prepare', decisionBody('demo-1', 'prepare', 'approve'));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });

    const pipeline = (await getPipeline(app, 'demo-1')).json();
    expect(pipeline.stages['prepare']?.status).toBe('done');
  });

  it('reject → 打回循环：needs-review → 重执行 → 再次挂起人工（failure.code=REJECTED）', async () => {
    const { app, token } = await harness();
    await startProject(app, token, 'demo-1');

    const res = await submitDecision(
      app,
      token,
      'prepare',
      decisionBody('demo-1', 'prepare', 'reject', { comment: '需求不清晰' }),
    );
    expect(res.statusCode).toBe(200);

    const pipeline = (await getPipeline(app, 'demo-1')).json();
    const prepare = pipeline.stages['prepare'];
    expect(prepare?.status).toBe('needs-review'); // 重执行后再次挂起人工
    expect(prepare?.failure?.code).toBe('REJECTED');
    expect(prepare?.failure?.attempts).toBe(1);
  });

  it('request-changes → 打回循环（failure.code=REQUEST_CHANGES）', async () => {
    const { app, token } = await harness();
    await startProject(app, token, 'demo-1');

    const res = await submitDecision(
      app,
      token,
      'prepare',
      decisionBody('demo-1', 'prepare', 'request-changes', { comment: '补充验收标准' }),
    );
    expect(res.statusCode).toBe(200);

    const pipeline = (await getPipeline(app, 'demo-1')).json();
    const prepare = pipeline.stages['prepare'];
    expect(prepare?.status).toBe('needs-review');
    expect(prepare?.failure?.code).toBe('REQUEST_CHANGES');
    expect(prepare?.failure?.attempts).toBe(1);
  });

  it('同 requestId 重复提交 → 幂等 200（AT-5）', async () => {
    const { app, token } = await harness();
    await startProject(app, token, 'demo-1');
    const payload = decisionBody('demo-1', 'prepare', 'approve', { requestId: rid('same') });

    const first = await submitDecision(app, token, 'prepare', payload);
    expect(first.statusCode).toBe(200);

    const second = await submitDecision(app, token, 'prepare', payload);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ ok: true });
  });

  it('对非 needs-review 阶段提交决策 → 409（StateGuardError，域冲突非业务状态）', async () => {
    const { app, token } = await harness();
    await startProject(app, token, 'demo-1');
    // develop 仍 pending，决策仅对 needs-review 有效
    const res = await submitDecision(app, token, 'develop', decisionBody('demo-1', 'develop', 'approve'));
    expect(res.statusCode).toBe(409);
    expect(res.json().error.name).toBe('StateGuardError');
  });

  it('请求体缺 requestId → 400（Fastify schema 校验，唯一 4xx 来源之一）', async () => {
    const { app, token } = await harness();
    const body = decisionBody('demo-1', 'prepare', 'approve') as { requestId?: string };
    delete body.requestId;
    const res = await submitDecision(app, token, 'prepare', body);
    expect(res.statusCode).toBe(400);
  });

  it('requestId 格式非法 → 422（AT-5 assertRequestId 运行时防线，FR-01）', async () => {
    const { app, token } = await harness();
    const res = await submitDecision(
      app,
      token,
      'prepare',
      decisionBody('demo-1', 'prepare', 'approve', { requestId: 'not-a-hex' }),
    );
    expect(res.statusCode).toBe(422);
    expect(res.json().error.name).toBe('TypeError');
  });
});

describe('POST /api/v1/stages/:stageId/retry', () => {
  it('failed 阶段显式重跑：attempts+1，修复后重执行并挂起人工', async () => {
    const { app, tool, token } = await harness({ prepare: failedResult('prepare') });
    await startProject(app, token, 'demo-1');

    // 首次执行失败 → failed
    let pipeline = (await getPipeline(app, 'demo-1')).json();
    expect(pipeline.stages['prepare']?.status).toBe('failed');

    tool.stageResults = {}; // 修复执行体

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/stages/prepare/retry',
      headers: authHeader(token),
      payload: { requestId: rid('r'), projectId: 'demo-1', stageId: 'prepare', reason: '已修复' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });

    pipeline = (await getPipeline(app, 'demo-1')).json();
    const prepare = pipeline.stages['prepare'];
    expect(prepare?.status).toBe('needs-review'); // SUCCESS 后挂起人工（默认 humanGate）
    expect(prepare?.failure?.attempts).toBe(2);
  });

  it('retry 请求体缺 requestId → 400（schema）', async () => {
    const { app, token } = await harness({ prepare: failedResult('prepare') });
    await startProject(app, token, 'demo-1');
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/stages/prepare/retry',
      headers: authHeader(token),
      payload: { projectId: 'demo-1', stageId: 'prepare' },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('AT-6：业务状态一律 HTTP 200', () => {
  it('FAILED → pipeline 200，stage.status=failed', async () => {
    const { app, token } = await harness({ prepare: failedResult('prepare') });
    await startProject(app, token, 'demo-1');
    const res = await getPipeline(app, 'demo-1');
    expect(res.statusCode).toBe(200);
    expect(res.json().stages['prepare']?.status).toBe('failed');
  });

  it('GATE_BLOCKED（工具返回）→ pipeline 200，stage.status=blocked', async () => {
    const { app, token } = await harness({ prepare: gateBlockedResult('prepare') });
    await startProject(app, token, 'demo-1');
    const res = await getPipeline(app, 'demo-1');
    expect(res.statusCode).toBe(200);
    expect(res.json().stages['prepare']?.status).toBe('blocked');
  });

  it('NEEDS_REVIEW → pipeline 200，stage.status=needs-review', async () => {
    const { app, token } = await harness();
    await startProject(app, token, 'demo-1');
    const res = await getPipeline(app, 'demo-1');
    expect(res.statusCode).toBe(200);
    expect(res.json().stages['prepare']?.status).toBe('needs-review');
  });

  it('真实 GateChain L2 拦截（develop 空 code 触发 required-artifact-types:code）→ develop=blocked 仍 200', async () => {
    const { app, token } = await harness();
    await startProject(app, token, 'demo-1');
    for (const stageId of ['prepare', 'requirement', 'architecture']) {
      await submitDecision(app, token, stageId, decisionBody('demo-1', stageId, 'approve', { requestId: rid(`approve-${stageId}`) }));
    }

    const res = await getPipeline(app, 'demo-1');
    expect(res.statusCode).toBe(200); // GATE_BLOCKED 业务体 200，不映射 4xx（AT-6 / QC-05）
    const pipeline = res.json();
    expect(pipeline.stages['prepare']?.status).toBe('done');
    // develop 阶段默认 L2 规则 required-artifact-types:code：空 code 产物 → 确定性打回
    expect(pipeline.stages['develop']?.status).toBe('blocked');
  });
});

describe('产物契约库（M-ORC-04 经 HTTP）', () => {
  it('POST artifacts → put；GET artifacts/:artifactId → resolve（checksum 往返）', async () => {
    const { app, token } = await harness();
    const content = JSON.stringify({ id: 1, title: '需求文档' });

    const putRes = await app.inject({
      method: 'POST',
      url: '/api/v1/artifacts',
      headers: authHeader(token),
      payload: { ref: makeArtifactRef('req-primary'), content },
    });
    expect(putRes.statusCode).toBe(200);
    const stored = putRes.json();
    expect(stored.artifactId).toBe('req-primary');
    expect(stored.version).toBe('v1');
    expect(stored.checksum).toBe(sha256(content)); // put 实算 checksum（幂等覆盖写基准）

    const getRes = await app.inject({ method: 'GET', url: '/api/v1/artifacts/req-primary' });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json()).toEqual({ content, checksum: sha256(content) });
  });

  it('不存在的产物 → 404', async () => {
    const { app } = await harness();
    const res = await app.inject({ method: 'GET', url: '/api/v1/artifacts/ghost' });
    expect(res.statusCode).toBe(404);
  });
});
