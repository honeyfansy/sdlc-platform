/**
 * 小循环自动回流（#2）测试：autoRework=true 时，code-review 产出 CodeReviewResult.verdict=reject
 * （映射 GATE_BLOCKED/FAILED）、test 产出 TestResultReport.failed>0（映射 FAILED/GATE_BLOCKED）
 * 且失败可重试（retryable=true）→ **免人工自动打回 develop 重跑**（rollbackTo(rejectToStepKey)），
 * 受 maxRollbacks 防死循环（超限挂起人工）；autoRework=false（缺省）保持人工打回（向后兼容）。
 *
 * 用内存 mock（createHarness），不 import 其他 orc-* 包；拓扑 = 小循环
 * prepare(ai) → develop(ai) → code-review(ai, rejectToStepKey='develop') → test(ai, rejectToStepKey='develop')。
 */
import { describe, expect, it } from 'vitest';
import type { FlowTemplate } from '@dlc/contracts';
import {
  blockedResult,
  createHarness,
  failedResult,
  needsReviewResult,
  successResult,
} from './mocks.js';
import { InMemoryAuditRepository } from '../src/audit-repository.js';

const PROJECT = 'auto-rework-001';

/** 小循环拓扑（缺口⑦）：prepare(ai) → develop(ai) → code-review(ai, rejectToStepKey='develop') → test(ai, rejectToStepKey='develop')。 */
const LOOP_TEMPLATE: FlowTemplate = {
  id: 'dlc/loop',
  version: 'v1.0.0',
  name: '小循环自动回流测试',
  scope: 'team',
  status: 'active',
  nodes: [
    { stageId: 'prepare', libraryRef: 'prepare', dependsOn: [], optional: false, mode: 'ai' },
    { stageId: 'develop', libraryRef: 'develop', dependsOn: [{ nodeId: 'prepare', waitFor: 'all' }], optional: false, mode: 'ai' },
    {
      stageId: 'code-review',
      libraryRef: 'code-review',
      dependsOn: [{ nodeId: 'develop', waitFor: 'all' }],
      optional: false,
      mode: 'ai',
      rejectToStepKey: 'develop',
    },
    {
      stageId: 'test',
      libraryRef: 'test',
      dependsOn: [{ nodeId: 'code-review', waitFor: 'all' }],
      optional: false,
      mode: 'ai',
      rejectToStepKey: 'develop',
    },
  ],
};

describe('小循环自动回流（#2：autoRework=true）', () => {
  it('code-review 评审不过（verdict=reject 映射 GATE_BLOCKED）→ 自动打回 develop 重跑，重跑后成功 → 全部 done', async () => {
    const audit = new InMemoryAuditRepository();
    const h = createHarness({
      resolveTemplate: async () => LOOP_TEMPLATE,
      autoRework: true,
      auditRepository: audit,
    });
    h.config.templates.set('dlc/loop@v1.0.0', LOOP_TEMPLATE);
    h.tool.queues.set('develop', [successResult('develop'), successResult('develop')]);
    // 第 1 轮 CR 拦截（verdict=reject）→ 第 2 轮（打回重做后）通过
    h.tool.queues.set('code-review', [blockedResult('code-review', 'CR_REJECTED', 'CR verdict=reject'), successResult('code-review')]);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('test', successResult('test'));

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['develop']?.status).toBe('done');
    expect(pipeline.stages['code-review']?.status).toBe('done');
    expect(pipeline.stages['test']?.status).toBe('done');
    // develop/code-review 各执行 2 次：证明自动回流发生后重新打回 develop 重跑（而非停留在 code-review 等人工）
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'develop').length).toBe(2);
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'code-review').length).toBe(2);
    // 审计链：自动回流由 rollbackTo 记账 action='rollback'（actor=system）
    const rollbacks = (await audit.list({ projectId: PROJECT })).filter(
      (r) => r.action === 'rollback',
    );
    expect(rollbacks).toHaveLength(1);
    expect(rollbacks[0]?.actor).toBe('system');
    expect(rollbacks[0]?.reason).toContain('自动回流');
  });

  it('code-review 执行失败（verdict=reject 映射 FAILED retryable）→ 自动打回 develop 重跑 → done', async () => {
    const h = createHarness({ resolveTemplate: async () => LOOP_TEMPLATE, autoRework: true });
    h.config.templates.set('dlc/loop@v1.0.0', LOOP_TEMPLATE);
    h.tool.queues.set('code-review', [failedResult('code-review', 'CR_REJECTED', 'CR verdict=reject'), successResult('code-review')]);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('develop', successResult('develop'));
    h.tool.results.set('test', successResult('test'));

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['develop']?.status).toBe('done');
    expect(pipeline.stages['code-review']?.status).toBe('done');
    expect(pipeline.stages['test']?.status).toBe('done');
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'develop').length).toBe(2);
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'code-review').length).toBe(2);
  });

  it('test 测试不过（failed>0 映射 FAILED）→ 自动打回 develop，整段 [develop..code-review..test] 复位重跑 → 全部 done', async () => {
    const h = createHarness({ resolveTemplate: async () => LOOP_TEMPLATE, autoRework: true });
    h.config.templates.set('dlc/loop@v1.0.0', LOOP_TEMPLATE);
    h.tool.queues.set('develop', [successResult('develop'), successResult('develop')]);
    h.tool.queues.set('code-review', [successResult('code-review'), successResult('code-review')]);
    // 第 1 轮测试不过（failed>0）→ 第 2 轮（打回重做后）通过
    h.tool.queues.set('test', [
      failedResult('test', 'TEST_FAILED', 'failed>0 测试不过'),
      successResult('test'),
    ]);
    h.tool.results.set('prepare', successResult('prepare'));

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['develop']?.status).toBe('done');
    expect(pipeline.stages['code-review']?.status).toBe('done');
    expect(pipeline.stages['test']?.status).toBe('done');
    // 打回 develop 复位整段：develop/code-review/test 各执行 2 次
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'develop').length).toBe(2);
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'code-review').length).toBe(2);
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'test').length).toBe(2);
  });

  it('回退次数超 maxRollbacks → 自动回流停止，阶段挂起人工（防死循环），start 不抛错', async () => {
    const audit = new InMemoryAuditRepository();
    const h = createHarness({
      resolveTemplate: async () => LOOP_TEMPLATE,
      autoRework: true,
      maxRollbacks: 1,
      auditRepository: audit,
    });
    h.config.templates.set('dlc/loop@v1.0.0', LOOP_TEMPLATE);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('develop', successResult('develop'));
    // CR 评审持续不过（verdict=reject 一直拦截）
    h.tool.results.set('code-review', blockedResult('code-review', 'CR_REJECTED', 'CR verdict=reject'));
    h.tool.results.set('test', successResult('test'));

    await h.engine.start({ projectId: PROJECT }); // 超限不抛错：挂起人工

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['develop']?.status).toBe('done');
    expect(pipeline.stages['code-review']?.status).toBe('blocked'); // 挂起人工（不再自动回退）
    expect(pipeline.stages['test']?.status).toBe('pending'); // 下游未启动
    // 只自动回流 1 次（maxRollbacks=1），第 2 次被限制：develop/code-review 各执行 2 次
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'develop').length).toBe(2);
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'code-review').length).toBe(2);
    // 审计链：1 次成功回流 + 1 次超限挂起（reason 标注 maxRollbacks）
    const rollbacks = (await audit.list({ projectId: PROJECT })).filter(
      (r) => r.action === 'rollback',
    );
    expect(rollbacks).toHaveLength(2);
    expect(rollbacks[1]?.reason).toContain('maxRollbacks=1');
    expect(rollbacks[1]?.reason).toContain('挂起人工');
  });

  it('E1 code-review 打回单独计数：超 maxCrRejects（独立于 maxRollbacks）→ 不再自动回流，code-review 挂起人工', async () => {
    const audit = new InMemoryAuditRepository();
    const h = createHarness({
      resolveTemplate: async () => LOOP_TEMPLATE,
      autoRework: true,
      maxCrRejects: 1,
      // 回退开发次数上限放宽到 5：证明是「CR 打回上限」先触发（与回退开发次数分开计数）
      maxRollbacks: 5,
      auditRepository: audit,
    });
    h.config.templates.set('dlc/loop@v1.0.0', LOOP_TEMPLATE);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('develop', successResult('develop'));
    // CR 评审持续不过（verdict=reject 一直拦截）
    h.tool.results.set('code-review', blockedResult('code-review', 'CR_REJECTED', 'CR verdict=reject'));
    h.tool.results.set('test', successResult('test'));

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['code-review']?.status).toBe('blocked'); // 挂起人工（CR 打回超限，不再自动回流）
    expect(pipeline.stages['test']?.status).toBe('pending');
    // 只自动回流 1 次（maxCrRejects=1），第 2 次 code-review 打回被限制：develop/code-review 各执行 2 次
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'develop').length).toBe(2);
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'code-review').length).toBe(2);
    // 审计链：1 次成功回流 + 1 次超 maxCrRejects 挂起（reason 标注 CR 打回上限，与 maxRollbacks 分开）
    const rollbacks = (await audit.list({ projectId: PROJECT })).filter(
      (r) => r.action === 'rollback',
    );
    expect(rollbacks).toHaveLength(2);
    expect(rollbacks[1]?.reason).toContain('maxCrRejects=1');
    expect(rollbacks[1]?.reason).toContain('挂起人工不再自动回流');
    expect(rollbacks[1]?.reason).not.toContain('maxRollbacks');
  });

  it('E2 resolveReworkLimits：CR 打回上限按阶段（模板）解析，覆盖全局默认', async () => {
    const audit = new InMemoryAuditRepository();
    const h = createHarness({
      resolveTemplate: async () => LOOP_TEMPLATE,
      autoRework: true,
      // 全局 maxCrRejects 放宽到 10，模板侧 code-review 解析为 1 → 证明按模板覆盖全局默认
      maxCrRejects: 10,
      resolveReworkLimits: (stageId) =>
        stageId === 'code-review' ? { maxCrRejects: 1 } : undefined,
      auditRepository: audit,
    });
    h.config.templates.set('dlc/loop@v1.0.0', LOOP_TEMPLATE);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('develop', successResult('develop'));
    h.tool.results.set('code-review', blockedResult('code-review', 'CR_REJECTED', 'CR verdict=reject'));
    h.tool.results.set('test', successResult('test'));

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['code-review']?.status).toBe('blocked'); // 模板解析 maxCrRejects=1 → 第 2 次打回即挂起
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'develop').length).toBe(2);
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'code-review').length).toBe(2);
    const rollbacks = (await audit.list({ projectId: PROJECT })).filter(
      (r) => r.action === 'rollback',
    );
    expect(rollbacks).toHaveLength(2);
    expect(rollbacks[1]?.reason).toContain('maxCrRejects=1');
  });
});

describe('小循环自动回流（#2：autoRework=false 缺省，向后兼容）', () => {
  it('code-review 评审不过（needs-review）→ 不自动回流，停在人工节点；人工 reject → 打回 develop（现有语义不变）', async () => {
    const h = createHarness({ resolveTemplate: async () => LOOP_TEMPLATE }); // autoRework 缺省 false
    h.config.templates.set('dlc/loop@v1.0.0', LOOP_TEMPLATE);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('develop', successResult('develop'));
    h.tool.results.set('code-review', needsReviewResult('code-review')); // CR 待人工裁决（verdict=reject 的 MVP 人工路径）
    h.tool.results.set('test', successResult('test'));

    await h.engine.start({ projectId: PROJECT });

    let pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['develop']?.status).toBe('done');
    expect(pipeline.stages['code-review']?.status).toBe('needs-review'); // 停在人工节点，不自动回流
    expect(pipeline.stages['test']?.status).toBe('pending');

    // 回退前把 develop 改为 FAILED：若人工 reject 打回 develop 重新执行，develop 应变为 failed（而非保持 done）
    h.tool.results.set('develop', failedResult('develop', 'DEV_RERUN_FAILED', 'dev 重跑失败'));

    await h.engine.submitDecision({
      requestId: 'c'.repeat(32),
      projectId: PROJECT,
      stageId: 'code-review',
      decision: { decision: 'reject', reviewer: 'reviewer', comment: 'CR 不过，打回开发', timestamp: '2026-01-01T00:00:00.000Z' },
    });

    pipeline = h.engine.getPipeline(PROJECT);
    // rejectToStepKey='develop' 生效：code-review 打回 → [develop..code-review] 复位 → develop 重跑 failed；code-review 停在 pending
    expect(pipeline.stages['develop']?.status).toBe('failed');
    expect(pipeline.stages['develop']?.failure?.code).toBe('DEV_RERUN_FAILED');
    expect(pipeline.stages['code-review']?.status).toBe('pending');
  });

  it('code-review 失败（FAILED retryable）→ 不自动回流，code-review 保持 failed 挂起人工 retry-stage（develop 未被重跑）', async () => {
    const h = createHarness({ resolveTemplate: async () => LOOP_TEMPLATE }); // autoRework 缺省 false
    h.config.templates.set('dlc/loop@v1.0.0', LOOP_TEMPLATE);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('develop', successResult('develop'));
    h.tool.results.set('code-review', failedResult('code-review', 'CR_REJECTED', 'CR verdict=reject'));
    h.tool.results.set('test', successResult('test'));

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['code-review']?.status).toBe('failed'); // 挂起人工（retry-stage / 介入）
    expect(pipeline.stages['develop']?.status).toBe('done');
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'develop').length).toBe(1); // develop 未被自动重跑
  });
});
