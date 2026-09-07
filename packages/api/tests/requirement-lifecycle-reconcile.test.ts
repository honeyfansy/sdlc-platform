/**
 * 需求 lifecycle 读侧对账：流程引擎跑完全部阶段后，org 需求实体应回写 lifecycle=done /
 * currentStage=末阶段（修复「9/9 done 但 lifecycle 仍 active、currentStage 仍 prepare」）。
 *
 * 验证链路：HTTP 建需求 + start（lifecycle→active, currentStage→prepare）→ 直接驱动
 * flowEngine 到全部终态 → GET /api/v1/requirements 列表与详情读侧对账落库 → lifecycle=done。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ArtifactRef, StageResult } from '@dlc/contracts';
import { assemble, buildApp, MockToolExecutor, type ComposedRuntime } from '../src/index.js';
import { authHeader, registerUser } from './helpers.js';

/** 每个阶段产出带元信息头的产物，保证机器阶段门禁（L1 契约头）通过（对齐 e2e makeTool）。 */
function success(stage: string, type: ArtifactRef['type']): StageResult {
  return {
    status: 'SUCCESS',
    artifacts: [
      {
        artifactId: `${stage}@v1`,
        type,
        stage,
        version: 'v1',
        uri: `artifacts/${stage}@v1`,
        checksum: `sha256:${stage}`,
        producedBy: 'mock-executor',
        metaHeader: {
          type,
          stage,
          generated_at: '2026-08-29T00:00:00.000Z',
          contractVersion: 'v1',
          based_on: {},
        },
      },
    ],
    metrics: { tokens: 0, durationMs: 0, retries: 0 },
  };
}

function makeTool(): MockToolExecutor {
  return new MockToolExecutor({
    prepare: success('prepare', 'req-doc'),
    requirement: success('requirement', 'req-doc'),
    architecture: success('architecture', 'arch-doc'),
    'test-strategy': success('test-strategy', 'test-strategy'),
    'test-case': success('test-case', 'test-case'),
    develop: success('develop', 'code'),
    'code-review': success('code-review', 'doc'),
    test: success('test', 'doc'),
    document: success('document', 'doc'),
  });
}

describe('需求 lifecycle 读侧对账', () => {
  let app: FastifyInstance;
  let runtime: ComposedRuntime;
  let userId = '';
  let token = '';
  let reqId = '';
  let projectId = '';

  beforeAll(async () => {
    runtime = await assemble({ toolExecutor: makeTool() });
    app = await buildApp(runtime);

    const u = await registerUser(app, 'reconcile-user');
    userId = u.id;
    token = u.token;

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/requirements',
      headers: authHeader(token),
      payload: {
        title: '对账测试需求',
        ownerId: userId,
        stageAssignments: [{ stageId: 'prepare', ownerIds: [userId] }],
      },
    });
    expect(created.statusCode).toBe(200);
    const body = created.json() as { id: string; projectId: string };
    reqId = body.id;
    projectId = body.projectId;
  });

  afterAll(async () => {
    await app.close();
  });

  /** 驱动 flowEngine：反复 approve 所有 needs-review 阶段，直到全部终态（对齐 e2e 主链路）。 */
  async function driveToTerminal(): Promise<void> {
    let pipeline = await runtime.flowEngine.getPipeline(projectId);
    let guard = 0;
    while (guard < 50) {
      const pending = Object.entries(pipeline.stages).filter(([, s]) => s.status === 'needs-review');
      if (pending.length === 0) break;
      for (const [stageId] of pending) {
        await runtime.flowEngine.submitDecision({
          requestId: `req-${++guard}`,
          projectId,
          stageId,
          decision: {
            decision: 'approve',
            reviewer: 'reconcile-user',
            comment: 'ok',
            timestamp: new Date().toISOString(),
          },
        });
      }
      pipeline = await runtime.flowEngine.getPipeline(projectId);
    }
  }

  it('start 后 lifecycle=active、currentStage=prepare（未对账前）', async () => {
    const start = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${reqId}/start`,
      headers: authHeader(token),
    });
    expect(start.statusCode).toBe(200);

    const list = await app.inject({ method: 'GET', url: '/api/v1/requirements' });
    // 不带分页参数 → 全量数组 Requirement[]（旧行为，向后兼容 getRequirements）
    const req = (list.json() as { id: string; lifecycle: string; currentStage?: string }[]).find(
      (r) => r.id === reqId,
    );
    expect(req?.lifecycle).toBe('active');
    expect(req?.currentStage).toBe('prepare');
  });

  it('流程全部终态后，读列表对账 → lifecycle=done、currentStage=document', async () => {
    await driveToTerminal();

    // 确认流程引擎侧已全部 done/skipped（对账前置事实）
    const pipeline = await runtime.flowEngine.getPipeline(projectId);
    for (const [, s] of Object.entries(pipeline.stages)) {
      expect(['done', 'skipped'].includes(s.status), `阶段 ${s.status} 应为 done/skipped`).toBe(true);
    }

    const list = await app.inject({ method: 'GET', url: '/api/v1/requirements' });
    // 不带分页参数 → 全量数组 Requirement[]（全量路径同样做读侧对账）
    const req = (list.json() as { id: string; lifecycle: string; currentStage?: string }[]).find(
      (r) => r.id === reqId,
    );
    expect(req?.lifecycle).toBe('done');
    expect(req?.currentStage).toBe('document');
  });

  it('列表双形态：不带分页参数 → Requirement[]；带 page/pageSize → {items,total,page,pageSize}', async () => {
    // 不带任何分页参数 → 全量数组 Requirement[]（旧行为，前端 getRequirements 全量读取契约）
    const raw = await app.inject({ method: 'GET', url: '/api/v1/requirements' });
    expect(raw.statusCode).toBe(200);
    const arr = raw.json() as { id: string; lifecycle: string }[];
    expect(Array.isArray(arr)).toBe(true);
    expect(arr.some((r) => r.id === reqId)).toBe(true);

    // 带 page/pageSize（任一参数出现即分页形态）→ { items, total, page, pageSize }
    // （主列表 getRequirementsPage 服务端分页契约；分页路径也做读侧对账）
    const paged = await app.inject({ method: 'GET', url: '/api/v1/requirements?page=1&pageSize=10' });
    expect(paged.statusCode).toBe(200);
    const body = paged.json() as {
      items: { id: string; lifecycle: string; currentStage?: string }[];
      total: number;
      page: number;
      pageSize: number;
    };
    expect(Array.isArray(body.items)).toBe(true);
    expect(body.page).toBe(1);
    expect(body.pageSize).toBe(10);
    expect(body.total).toBeGreaterThanOrEqual(1);
    const hit = body.items.find((r) => r.id === reqId);
    expect(hit?.lifecycle).toBe('done');
    expect(hit?.currentStage).toBe('document');
  });

  it('读详情同样对账 → lifecycle=done（幂等）', async () => {
    const detail = await app.inject({ method: 'GET', url: `/api/v1/requirements/${reqId}` });
    const body = detail.json() as { lifecycle: string; currentStage?: string };
    expect(body.lifecycle).toBe('done');
    expect(body.currentStage).toBe('document');
  });
});
