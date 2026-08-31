/**
 * 小循环自动回流（#2）测试：autoRework=true 时，cr 产出 CodeReviewResult.verdict=reject
 * （映射 GATE_BLOCKED/FAILED）、test 产出 TestResultReport.failed>0（映射 FAILED/GATE_BLOCKED）
 * 且失败可重试（retryable=true）→ **免人工自动打回 dev 重跑**（rollbackTo(rejectToStepKey)），
 * 受 maxRollbacks 防死循环（超限挂起人工）；autoRework=false（缺省）保持人工打回（向后兼容）。
 *
 * 用内存 mock（createHarness），不 import 其他 orc-* 包；拓扑 = 小循环
 * prepare(ai) → dev(ai) → cr(ai, rejectToStepKey='dev') → test(ai, rejectToStepKey='dev')。
 */
import { describe, expect, it } from 'vitest';
import type { FlowTemplate, StageNode } from '@dlc/contracts';
import {
  blockedResult,
  createHarness,
  failedResult,
  needsReviewResult,
  successResult,
} from './mocks.js';
import { InMemoryAuditRepository } from '../src/audit-repository.js';

const PROJECT = 'auto-rework-001';

/** 小循环拓扑（缺口⑦）：prepare(ai) → dev(ai) → cr(ai, rejectToStepKey='dev') → test(ai, rejectToStepKey='dev')。 */
const LOOP_TEMPLATE: FlowTemplate = {
  id: 'dlc/loop',
  version: 'v1.0.0',
  name: '小循环自动回流测试',
  scope: 'team',
  status: 'active',
  nodes: [
    { stageId: 'prepare', libraryRef: 'prepare', dependsOn: [], optional: false, mode: 'ai' },
    { stageId: 'dev', libraryRef: 'dev', dependsOn: [{ nodeId: 'prepare', waitFor: 'all' }], optional: false, mode: 'ai' },
    {
      stageId: 'cr',
      libraryRef: 'cr' as StageNode['libraryRef'],
      dependsOn: [{ nodeId: 'dev', waitFor: 'all' }],
      optional: false,
      mode: 'ai',
      rejectToStepKey: 'dev',
    },
    {
      stageId: 'test',
      libraryRef: 'test',
      dependsOn: [{ nodeId: 'cr', waitFor: 'all' }],
      optional: false,
      mode: 'ai',
      rejectToStepKey: 'dev',
    },
  ],
};

describe('小循环自动回流（#2：autoRework=true）', () => {
  it('cr 评审不过（verdict=reject 映射 GATE_BLOCKED）→ 自动打回 dev 重跑，重跑后成功 → 全部 done', async () => {
    const audit = new InMemoryAuditRepository();
    const h = createHarness({
      resolveTemplate: async () => LOOP_TEMPLATE,
      autoRework: true,
      auditRepository: audit,
    });
    h.config.templates.set('dlc/loop@v1.0.0', LOOP_TEMPLATE);
    h.tool.queues.set('dev', [successResult('dev'), successResult('dev')]);
    // 第 1 轮 CR 拦截（verdict=reject）→ 第 2 轮（打回重做后）通过
    h.tool.queues.set('cr', [blockedResult('cr', 'CR_REJECTED', 'CR verdict=reject'), successResult('cr')]);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('test', successResult('test'));

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['dev']?.status).toBe('done');
    expect(pipeline.stages['cr']?.status).toBe('done');
    expect(pipeline.stages['test']?.status).toBe('done');
    // dev/cr 各执行 2 次：证明自动回流发生后重新打回 dev 重跑（而非停留在 cr 等人工）
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'dev').length).toBe(2);
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'cr').length).toBe(2);
    // 审计链：自动回流由 rollbackTo 记账 action='rollback'（actor=system）
    const rollbacks = (await audit.list({ projectId: PROJECT })).filter(
      (r) => r.action === 'rollback',
    );
    expect(rollbacks).toHaveLength(1);
    expect(rollbacks[0]?.actor).toBe('system');
    expect(rollbacks[0]?.reason).toContain('自动回流');
  });

  it('cr 执行失败（verdict=reject 映射 FAILED retryable）→ 自动打回 dev 重跑 → done', async () => {
    const h = createHarness({ resolveTemplate: async () => LOOP_TEMPLATE, autoRework: true });
    h.config.templates.set('dlc/loop@v1.0.0', LOOP_TEMPLATE);
    h.tool.queues.set('cr', [failedResult('cr', 'CR_REJECTED', 'CR verdict=reject'), successResult('cr')]);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('dev', successResult('dev'));
    h.tool.results.set('test', successResult('test'));

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['dev']?.status).toBe('done');
    expect(pipeline.stages['cr']?.status).toBe('done');
    expect(pipeline.stages['test']?.status).toBe('done');
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'dev').length).toBe(2);
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'cr').length).toBe(2);
  });

  it('test 测试不过（failed>0 映射 FAILED）→ 自动打回 dev，整段 [dev..cr..test] 复位重跑 → 全部 done', async () => {
    const h = createHarness({ resolveTemplate: async () => LOOP_TEMPLATE, autoRework: true });
    h.config.templates.set('dlc/loop@v1.0.0', LOOP_TEMPLATE);
    h.tool.queues.set('dev', [successResult('dev'), successResult('dev')]);
    h.tool.queues.set('cr', [successResult('cr'), successResult('cr')]);
    // 第 1 轮测试不过（failed>0）→ 第 2 轮（打回重做后）通过
    h.tool.queues.set('test', [
      failedResult('test', 'TEST_FAILED', 'failed>0 测试不过'),
      successResult('test'),
    ]);
    h.tool.results.set('prepare', successResult('prepare'));

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['dev']?.status).toBe('done');
    expect(pipeline.stages['cr']?.status).toBe('done');
    expect(pipeline.stages['test']?.status).toBe('done');
    // 打回 dev 复位整段：dev/cr/test 各执行 2 次
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'dev').length).toBe(2);
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'cr').length).toBe(2);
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
    h.tool.results.set('dev', successResult('dev'));
    // CR 评审持续不过（verdict=reject 一直拦截）
    h.tool.results.set('cr', blockedResult('cr', 'CR_REJECTED', 'CR verdict=reject'));
    h.tool.results.set('test', successResult('test'));

    await h.engine.start({ projectId: PROJECT }); // 超限不抛错：挂起人工

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['dev']?.status).toBe('done');
    expect(pipeline.stages['cr']?.status).toBe('blocked'); // 挂起人工（不再自动回退）
    expect(pipeline.stages['test']?.status).toBe('pending'); // 下游未启动
    // 只自动回流 1 次（maxRollbacks=1），第 2 次被限制：dev/cr 各执行 2 次
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'dev').length).toBe(2);
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'cr').length).toBe(2);
    // 审计链：1 次成功回流 + 1 次超限挂起（reason 标注 maxRollbacks）
    const rollbacks = (await audit.list({ projectId: PROJECT })).filter(
      (r) => r.action === 'rollback',
    );
    expect(rollbacks).toHaveLength(2);
    expect(rollbacks[1]?.reason).toContain('maxRollbacks=1');
    expect(rollbacks[1]?.reason).toContain('挂起人工');
  });

  it('E1 CR 打回单独计数：超 maxCrRejects（独立于 maxRollbacks）→ 不再自动回流，cr 挂起人工', async () => {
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
    h.tool.results.set('dev', successResult('dev'));
    // CR 评审持续不过（verdict=reject 一直拦截）
    h.tool.results.set('cr', blockedResult('cr', 'CR_REJECTED', 'CR verdict=reject'));
    h.tool.results.set('test', successResult('test'));

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['cr']?.status).toBe('blocked'); // 挂起人工（CR 打回超限，不再自动回流）
    expect(pipeline.stages['test']?.status).toBe('pending');
    // 只自动回流 1 次（maxCrRejects=1），第 2 次 CR 打回被限制：dev/cr 各执行 2 次
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'dev').length).toBe(2);
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'cr').length).toBe(2);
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
      // 全局 maxCrRejects 放宽到 10，模板侧 cr 解析为 1 → 证明按模板覆盖全局默认
      maxCrRejects: 10,
      resolveReworkLimits: (stageId) =>
        stageId === 'cr' ? { maxCrRejects: 1 } : undefined,
      auditRepository: audit,
    });
    h.config.templates.set('dlc/loop@v1.0.0', LOOP_TEMPLATE);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('dev', successResult('dev'));
    h.tool.results.set('cr', blockedResult('cr', 'CR_REJECTED', 'CR verdict=reject'));
    h.tool.results.set('test', successResult('test'));

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['cr']?.status).toBe('blocked'); // 模板解析 maxCrRejects=1 → 第 2 次打回即挂起
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'dev').length).toBe(2);
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'cr').length).toBe(2);
    const rollbacks = (await audit.list({ projectId: PROJECT })).filter(
      (r) => r.action === 'rollback',
    );
    expect(rollbacks).toHaveLength(2);
    expect(rollbacks[1]?.reason).toContain('maxCrRejects=1');
  });
});

describe('小循环自动回流（#2：autoRework=false 缺省，向后兼容）', () => {
  it('cr 评审不过（needs-review）→ 不自动回流，停在人工节点；人工 reject → 打回 dev（现有语义不变）', async () => {
    const h = createHarness({ resolveTemplate: async () => LOOP_TEMPLATE }); // autoRework 缺省 false
    h.config.templates.set('dlc/loop@v1.0.0', LOOP_TEMPLATE);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('dev', successResult('dev'));
    h.tool.results.set('cr', needsReviewResult('cr')); // CR 待人工裁决（verdict=reject 的 MVP 人工路径）
    h.tool.results.set('test', successResult('test'));

    await h.engine.start({ projectId: PROJECT });

    let pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['dev']?.status).toBe('done');
    expect(pipeline.stages['cr']?.status).toBe('needs-review'); // 停在人工节点，不自动回流
    expect(pipeline.stages['test']?.status).toBe('pending');

    // 回退前把 dev 改为 FAILED：若人工 reject 打回 dev 重新执行，dev 应变为 failed（而非保持 done）
    h.tool.results.set('dev', failedResult('dev', 'DEV_RERUN_FAILED', 'dev 重跑失败'));

    await h.engine.submitDecision({
      requestId: 'c'.repeat(32),
      projectId: PROJECT,
      stageId: 'cr',
      decision: { decision: 'reject', reviewer: 'reviewer', comment: 'CR 不过，打回开发', timestamp: '2026-01-01T00:00:00.000Z' },
    });

    pipeline = h.engine.getPipeline(PROJECT);
    // rejectToStepKey='dev' 生效：cr 打回 → [dev..cr] 复位 → dev 重跑 failed；cr 停在 pending
    expect(pipeline.stages['dev']?.status).toBe('failed');
    expect(pipeline.stages['dev']?.failure?.code).toBe('DEV_RERUN_FAILED');
    expect(pipeline.stages['cr']?.status).toBe('pending');
  });

  it('cr 失败（FAILED retryable）→ 不自动回流，cr 保持 failed 挂起人工 retry-stage（dev 未被重跑）', async () => {
    const h = createHarness({ resolveTemplate: async () => LOOP_TEMPLATE }); // autoRework 缺省 false
    h.config.templates.set('dlc/loop@v1.0.0', LOOP_TEMPLATE);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('dev', successResult('dev'));
    h.tool.results.set('cr', failedResult('cr', 'CR_REJECTED', 'CR verdict=reject'));
    h.tool.results.set('test', successResult('test'));

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['cr']?.status).toBe('failed'); // 挂起人工（retry-stage / 介入）
    expect(pipeline.stages['dev']?.status).toBe('done');
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'dev').length).toBe(1); // dev 未被自动重跑
  });
});
