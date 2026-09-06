/**
 * FlowEngineImpl + PostgresPipelineStateStore 集成测试（真实 Postgres）——
 * 证明编排层 pipeline 状态快照已**外置落库**（读模型外置第三步，api 重启后可读）。
 *
 * 连接：env TEST_DATABASE_URL 优先，缺省本地开发库。
 * 隔离：beforeEach 只清本文件前缀（engine-%，避免与 postgres-pipeline-state-store.test.ts
 * 并行 worker 互删数据）。
 * 关键断言：start 后 load 读到与 getPipeline 一致的快照；needs-review 中间态落库；
 * approve 后 done 终态落库；**全新引擎 + 全新 Pool 实例仍能读到**（模拟 api 重启）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createHarness, needsReviewResult, successResult } from './mocks.js';
import {
  ensureProjectSnapshotSchema,
  PostgresPipelineStateStore,
} from '../src/postgres-pipeline-state-store.js';

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc_test';
const PROJECT = 'engine-persist-001';

let pool: pg.Pool;

function approveDecision(requestId: string, opts: { stageId?: string } = {}) {
  return {
    requestId,
    projectId: PROJECT,
    // ADR-002（commit 021ad62）：缺省 develop（历史调用不变）；收口 test-case 阻断式
    // human-gate 时显式传 stageId: 'test-case'。
    stageId: opts.stageId ?? 'develop',
    decision: {
      decision: 'approve' as const,
      reviewer: 'u1',
      timestamp: '2026-01-01T00:00:00.000Z',
    },
  };
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  await ensureProjectSnapshotSchema(pool);
});

beforeEach(async () => {
  await pool.query(`DELETE FROM project_snapshot WHERE project_id LIKE 'engine-%'`);
});

afterAll(async () => {
  await pool.end();
});

describe('FlowEngineImpl 注入 PostgresPipelineStateStore（状态外置落库）', () => {
  it('start 后快照已外置：load 读到与 getPipeline 一致的快照（默认模板全 SUCCESS → 全 done）', async () => {
    const store = new PostgresPipelineStateStore(pool);
    const h = createHarness({ pipelineStateStore: store });
    await h.engine.start({ projectId: PROJECT });
    // ADR-002（commit 021ad62）：默认模板 test-case 配阻断式 human-gate —— SUCCESS 也先落
    // needs-review，start 返回时 test/document 仍停在 pending。先 approve 收口 test-case，
    // 全 DAG 才推进 done；随后 load 读到的是全 done 终态快照。
    await h.engine.submitDecision(approveDecision('eng-ap-full', { stageId: 'test-case' }));

    const loaded = await store.load(PROJECT);
    expect(loaded).toBeDefined();
    expect(loaded!.projectId).toBe(PROJECT);
    expect(loaded!.templateRef).toEqual({ id: 'dlc/default-flow', version: 'v1.0.0' });
    // await 语义：每次落态（start 与 approve 收口后）都已写库，load 与引擎内存快照一致
    expect(loaded).toEqual(h.engine.getPipeline(PROJECT));
    for (const [stageId, state] of Object.entries(loaded!.stages)) {
      expect(state.status, `${stageId} 应 done`).toBe('done');
    }
  });

  it('start→approve→load：needs-review 中间态落库，approve 后 done 终态落库（状态已外置）', async () => {
    const store = new PostgresPipelineStateStore(pool);
    const h = createHarness({ pipelineStateStore: store });
    h.tool.queues.set('develop', [needsReviewResult('develop'), successResult('develop')]);
    await h.engine.start({ projectId: PROJECT });

    // 中间态：develop 挂起 needs-review（工具 NEEDS_REVIEW，非阻断），test-case 走阻断式
    // human-gate（ADR-002/commit 021ad62）也落 needs-review —— 下游 test/document 未推进，
    // 快照应如实反映两路 needs-review。
    const mid = await store.load(PROJECT);
    expect(mid!.stages.develop?.status).toBe('needs-review');
    expect(mid!.stages.develop?.prevStatus).toBe('in-progress');
    expect(mid!.stages['test-case']?.status).toBe('needs-review');
    expect(mid!.stages.test?.status).toBe('pending');
    // 两路 HITL 请求并存（develop 非阻断 + test-case 阻断式 human-gate）—— 按 stageId 精确断言
    expect(h.hitl.requests.filter((r) => r.stageId === 'develop')).toHaveLength(1);
    expect(h.hitl.requests.filter((r) => r.stageId === 'test-case')).toHaveLength(1);
    expect(h.hitl.requests.find((r) => r.stageId === 'develop')?.blocking).toBe(false);
    expect(h.hitl.requests.find((r) => r.stageId === 'test-case')?.blocking).toBe(true);

    // 第一拍：人工放行 develop → needs-review 收口 done，code-review 推进 done；
    // test-case 仍是阻断式 needs-review，test/document 未到。
    await h.engine.submitDecision(approveDecision('eng-ap-1'));
    expect(h.engine.getPipeline(PROJECT).stages.develop?.status).toBe('done');
    expect(h.engine.getPipeline(PROJECT).stages['test-case']?.status).toBe('needs-review');
    expect(h.engine.getPipeline(PROJECT).stages.test?.status).toBe('pending');

    // 第二拍：收口 test-case → test/document 继续流转全 done
    await h.engine.submitDecision(approveDecision('eng-tc-1', { stageId: 'test-case' }));

    // 终态：两路收口后全 done —— 快照外置完成
    const final = await store.load(PROJECT);
    expect(final!.stages.develop?.status).toBe('done');
    expect(final!.stages.test?.status).toBe('done');
    expect(final!.stages.document?.status).toBe('done');
    expect(final).toEqual(h.engine.getPipeline(PROJECT));
  });

  it('api 重启模拟：全新引擎 + 全新 Pool 实例仍能从 DB 读到已落库 done 快照（读模型外置）', async () => {
    const store1 = new PostgresPipelineStateStore(pool);
    const h = createHarness({ pipelineStateStore: store1 });
    h.tool.queues.set('develop', [needsReviewResult('develop'), successResult('develop')]);
    await h.engine.start({ projectId: PROJECT });
    await h.engine.submitDecision(approveDecision('eng-ap-2'));
    // ADR-002（commit 021ad62）：test-case 阻断式 human-gate —— approve 收口后
    // test/document 才推进 done，落库终态为全 done（重启后从 DB 读到全 done）。
    await h.engine.submitDecision(approveDecision('eng-tc-2', { stageId: 'test-case' }));

    // 模拟 api 重启：新连接池 + 新 store 实例（无任何内存状态），从 DB 恢复读模型
    const pool2 = new pg.Pool({ connectionString: TEST_DATABASE_URL });
    try {
      const store2 = new PostgresPipelineStateStore(pool2);
      const recovered = await store2.load(PROJECT);
      expect(recovered).toBeDefined();
      expect(recovered!.stages.develop?.status).toBe('done');
      expect(recovered!.stages.test?.status).toBe('done');
      expect(recovered!.stages.document?.status).toBe('done');
      // 与引擎内存快照一致（进程内执行与 DB 读模型同源）
      expect(recovered).toEqual(h.engine.getPipeline(PROJECT));
    } finally {
      await pool2.end();
    }
  });

  it('list 反映已落库项目（引擎注入 store 后 list 可见，供控制面项目列表）', async () => {
    const store = new PostgresPipelineStateStore(pool);
    const h = createHarness({ pipelineStateStore: store });
    await h.engine.start({ projectId: PROJECT });

    const ids = await store.list();
    expect(ids).toContain(PROJECT);
  });
});
