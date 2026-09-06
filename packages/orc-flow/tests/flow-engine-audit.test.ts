/**
 * FlowEngineImpl + PostgresAuditRepository 集成测试（真实 Postgres）——
 * 证明编排层关键动作（启动/决策/重跑/暂停/落态）已**审计入链**（N-08 审计要求，第四步）。
 *
 * 连接：env TEST_DATABASE_URL 优先，缺省本地开发库。
 * 隔离：beforeEach 只清本文件前缀（engine-audit-%，避免与其他并行 worker 互删数据）。
 * 关键断言：start→approve→retry 后 list 到 workflow-start / approve / retry-stage
 * （+ stage-blocked / stage-done），决策记录携带 reviewer/decision/reason/requestId；
 * 审计 append 失败不阻断主流程（try/catch 旁路）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { createHarness, needsReviewResult } from './mocks.js';
import type { AuditRepository } from '../src/audit-repository.js';
import {
  ensureAuditLogSchema,
  PostgresAuditRepository,
} from '../src/postgres-audit-repository.js';

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc_test';
const PROJECT = 'engine-audit-001';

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
      comment: '产物确认通过',
      timestamp: '2026-01-01T00:00:00.000Z',
    },
  };
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  await ensureAuditLogSchema(pool);
});

beforeEach(async () => {
  await pool.query(`DELETE FROM audit_log WHERE project_id LIKE 'engine-audit-%'`);
});

afterAll(async () => {
  await pool.end();
});

describe('FlowEngineImpl 注入 PostgresAuditRepository（审计链落库）', () => {
  it('start→approve→retry 审计链：workflow-start / approve / retry-stage（+stage-blocked/stage-done）', async () => {
    const repo = new PostgresAuditRepository(pool);
    const h = createHarness({ auditRepository: repo });
    // develop 首轮 needs-review（挂起等裁决）；test 门禁拦截（用于 retry-stage 场景）
    h.tool.queues.set('develop', [needsReviewResult('develop')]);
    h.gate.decisions.set(`${PROJECT}:test`, 'block');
    await h.engine.start({ projectId: PROJECT });

    // develop 挂起 needs-review：workflow-start 已入链
    expect(h.engine.getPipeline(PROJECT).stages.develop?.status).toBe('needs-review');
    let records = await repo.list({ projectId: PROJECT });
    expect(records.map((r) => r.action)).toContain('workflow-start');
    const ws = records.find((r) => r.action === 'workflow-start')!;
    expect(ws.actor).toBe('system');
    expect(ws.stageId).toBeUndefined();

    // approve 放行 develop → needs-review 收口 done，code-review 推进 done；
    // test-case 仍是阻断式 needs-review（ADR-002/commit 021ad62），test 尚未执行。
    await h.engine.submitDecision(approveDecision('aud-ap-1'));
    expect(h.engine.getPipeline(PROJECT).stages.develop?.status).toBe('done');
    // 先收口 test-case，test 阶段才真正执行并撞上门禁 block —— stage-blocked 审计记录
    // 由此产生，这一步不能省（否则 test 停在 pending，门禁 block 无从触发）。
    await h.engine.submitDecision(approveDecision('aud-ap-1-tc', { stageId: 'test-case' }));
    expect(h.engine.getPipeline(PROJECT).stages.test?.status).toBe('blocked');

    // 解除门禁 → retry-stage 重跑 test → done → document 推进
    h.gate.decisions.delete(`${PROJECT}:test`);
    await h.engine.retryStage({
      requestId: 'aud-retry-1',
      projectId: PROJECT,
      stageId: 'test',
      reason: '门禁已解除，重跑',
    });
    expect(h.engine.getPipeline(PROJECT).stages.test?.status).toBe('done');

    records = await repo.list({ projectId: PROJECT });
    const actions = records.map((r) => r.action);
    expect(actions).toContain('workflow-start');
    expect(actions).toContain('approve');
    expect(actions).toContain('retry-stage');
    expect(actions).toContain('stage-blocked');
    expect(actions).toContain('stage-done');

    // approve 记录：actor=reviewer / decision / reason=comment / requestId
    const approve = records.find((r) => r.action === 'approve')!;
    expect(approve.actor).toBe('u1');
    expect(approve.decision).toBe('approve');
    expect(approve.reason).toBe('产物确认通过');
    expect(approve.requestId).toBe('aud-ap-1');
    expect(approve.stageId).toBe('develop');
    expect(approve.projectId).toBe(PROJECT);

    // retry-stage 记录：actor=system / reason=signal.reason / requestId
    const retry = records.find((r) => r.action === 'retry-stage')!;
    expect(retry.actor).toBe('system');
    expect(retry.reason).toBe('门禁已解除，重跑');
    expect(retry.requestId).toBe('aud-retry-1');
    expect(retry.stageId).toBe('test');

    // stage-blocked 记录：reason=门禁拦截摘要
    const blocked = records.find((r) => r.action === 'stage-blocked')!;
    expect(blocked.stageId).toBe('test');
    expect(blocked.reason).toContain('门禁拦截');

    // timestamp 升序（按引擎时钟）
    const timestamps = records.map((r) => r.timestamp);
    expect([...timestamps].sort()).toEqual(timestamps);
  });

  it('审计 append 失败不阻断主流程（try/catch 旁路，与观测 emit() 同风格）', async () => {
    const failing: AuditRepository = {
      append: async () => {
        throw new Error('audit unavailable');
      },
      list: async () => [],
    };
    const h = createHarness({ auditRepository: failing });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      // 全 DAG 跑到 done：每次 audit 都抛，但状态转移/调度不受影响
      await h.engine.start({ projectId: PROJECT });
      // ADR-002（commit 021ad62）：默认模板 test-case 阻断式 human-gate —— start 返回时
      // test/document 停在 pending。audit 故障旁路同样不阻断 submitDecision（audit() 内部
      // try/catch），approve 收口 test-case 后全 DAG 才推进 done。
      await h.engine.submitDecision(approveDecision('aud-tc-bypass', { stageId: 'test-case' }));
      const pipeline = h.engine.getPipeline(PROJECT);
      for (const [stageId, state] of Object.entries(pipeline.stages)) {
        expect(state.status, `${stageId} 应 done`).toBe('done');
      }
      // 审计故障确实被响亮记日志（至少一次）
      expect(spy.mock.calls.length).toBeGreaterThan(0);
    } finally {
      spy.mockRestore();
    }
  });
});
