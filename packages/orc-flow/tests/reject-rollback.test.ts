/**
 * rejectToStepKey 回退阶段点测试：test 打回 → 回退到 dev（跳过 code-review），
 * 而非仅重做当前阶段。用内存 mock（createHarness），不 import 其他 orc-* 包。
 * 另含小循环拓扑（dev→cr→test，缺口⑦）：cr 评审不过 / test 测试不过均打回 dev。
 */
import { describe, expect, it } from 'vitest';
import type { FlowTemplate, StageNode } from '@dlc/contracts';
import { createHarness, failedResult, needsReviewResult, successResult } from './mocks.js';

const PROJECT = 'rollback-001';

/** prepare(ai) → dev(ai) → test(ai, rejectToStepKey='dev')。 */
const ROLLBACK_TEMPLATE: FlowTemplate = {
  id: 'dlc/rollback',
  version: 'v1.0.0',
  name: '回退测试',
  scope: 'team',
  status: 'active',
  nodes: [
    { stageId: 'prepare', libraryRef: 'prepare', dependsOn: [], optional: false, mode: 'ai' },
    { stageId: 'dev', libraryRef: 'dev', dependsOn: [{ nodeId: 'prepare', waitFor: 'all' }], optional: false, mode: 'ai' },
    {
      stageId: 'test',
      libraryRef: 'test',
      dependsOn: [{ nodeId: 'dev', waitFor: 'all' }],
      optional: false,
      mode: 'ai',
      rejectToStepKey: 'dev',
    },
  ],
};

/** 小循环拓扑（缺口⑦）：prepare(ai) → dev(ai) → cr(ai, rejectToStepKey='dev') → test(ai, rejectToStepKey='dev')。 */
const LOOP_TEMPLATE: FlowTemplate = {
  id: 'dlc/loop',
  version: 'v1.0.0',
  name: '小循环回退测试',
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

describe('rejectToStepKey 回退阶段点', () => {
  it('test 打回 → 回退到 dev 重新执行（dev 重跑 failed 证明回退发生）', async () => {
    const h = createHarness({ resolveTemplate: async () => ROLLBACK_TEMPLATE });
    h.config.templates.set('dlc/rollback@v1.0.0', ROLLBACK_TEMPLATE);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('dev', successResult('dev'));
    h.tool.results.set('test', needsReviewResult('test'));

    await h.engine.start({ projectId: PROJECT });

    let pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['dev']?.status).toBe('done');
    expect(pipeline.stages['test']?.status).toBe('needs-review');

    // 回退前把 dev 改为 FAILED：若回退到 dev 重新执行，dev 应变为 failed（而非保持 done）。
    h.tool.results.set('dev', failedResult('dev', 'DEV_RERUN_FAILED', 'dev 重跑失败'));

    await h.engine.submitDecision({
      requestId: 'b'.repeat(32),
      projectId: PROJECT,
      stageId: 'test',
      decision: { decision: 'request-changes', reviewer: 'qa', comment: '测试失败回开发', timestamp: '2026-01-01T00:00:00.000Z' },
    });

    pipeline = h.engine.getPipeline(PROJECT);
    // 回退到 dev：dev 被重新执行 → failed（证明 rejectToStepKey 生效，而非仅重做 test）
    expect(pipeline.stages['dev']?.status).toBe('failed');
    expect(pipeline.stages['dev']?.failure?.code).toBe('DEV_RERUN_FAILED');
  });

  it('回退次数超阈值（maxRollbacks）→ 抛 StateGuardError 提请人工，防死循环', async () => {
    const h = createHarness({ resolveTemplate: async () => ROLLBACK_TEMPLATE, maxRollbacks: 1 });
    h.config.templates.set('dlc/rollback@v1.0.0', ROLLBACK_TEMPLATE);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('dev', successResult('dev'));
    h.tool.results.set('test', needsReviewResult('test'));

    await h.engine.start({ projectId: PROJECT });
    expect(h.engine.getPipeline(PROJECT).stages['test']?.status).toBe('needs-review');

    // 第 1 次回退：成功（回退 dev，dev 重跑 done，test 再 needs-review）
    await h.engine.submitDecision({
      requestId: 'a'.repeat(32),
      projectId: PROJECT,
      stageId: 'test',
      decision: { decision: 'request-changes', reviewer: 'qa', comment: '回开发', timestamp: '2026-01-01T00:00:00.000Z' },
    });
    expect(h.engine.getPipeline(PROJECT).stages['test']?.status).toBe('needs-review');

    // 第 2 次回退：超 maxRollbacks=1 → 抛 StateGuardError
    await expect(
      h.engine.submitDecision({
        requestId: 'b'.repeat(32),
        projectId: PROJECT,
        stageId: 'test',
        decision: { decision: 'request-changes', reviewer: 'qa', comment: '又回开发', timestamp: '2026-01-01T00:00:00.000Z' },
      }),
    ).rejects.toThrow(/回退次数已达上限/);
  });
});

describe('小循环拓扑打回（缺口⑦：dev→cr→test）', () => {
  it('cr 评审不过（verdict=reject）→ 打回 dev 重新执行（dev 重跑 failed 证明回退发生）', async () => {
    const h = createHarness({ resolveTemplate: async () => LOOP_TEMPLATE });
    h.config.templates.set('dlc/loop@v1.0.0', LOOP_TEMPLATE);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('dev', successResult('dev'));
    h.tool.results.set('cr', needsReviewResult('cr')); // CR 待人工裁决（评审结论=reject 的 MVP 人工路径）
    h.tool.results.set('test', successResult('test'));

    await h.engine.start({ projectId: PROJECT });

    let pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['dev']?.status).toBe('done');
    expect(pipeline.stages['cr']?.status).toBe('needs-review');
    expect(pipeline.stages['test']?.status).toBe('pending'); // 评审未过，测试不启动

    // 回退前把 dev 改为 FAILED：若回退到 dev 重新执行，dev 应变为 failed（而非保持 done）
    h.tool.results.set('dev', failedResult('dev', 'DEV_RERUN_FAILED', 'dev 重跑失败'));

    await h.engine.submitDecision({
      requestId: 'c'.repeat(32),
      projectId: PROJECT,
      stageId: 'cr',
      decision: { decision: 'reject', reviewer: 'reviewer', comment: 'CR 不过，打回开发', timestamp: '2026-01-01T00:00:00.000Z' },
    });

    pipeline = h.engine.getPipeline(PROJECT);
    // rejectToStepKey='dev' 生效：cr 打回 → [dev..cr] 复位 → dev 重跑 failed；cr 因上游失败停在 pending
    expect(pipeline.stages['dev']?.status).toBe('failed');
    expect(pipeline.stages['dev']?.failure?.code).toBe('DEV_RERUN_FAILED');
    expect(pipeline.stages['cr']?.status).toBe('pending');
  });

  it('test 测试不过（failed>0）→ 打回 dev，整段 [dev..cr..test] 复位重跑', async () => {
    const h = createHarness({ resolveTemplate: async () => LOOP_TEMPLATE });
    h.config.templates.set('dlc/loop@v1.0.0', LOOP_TEMPLATE);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('dev', successResult('dev'));
    h.tool.results.set('cr', successResult('cr'));
    h.tool.results.set('test', needsReviewResult('test')); // 测试结果待裁决（failed>0 的 MVP 人工路径）

    await h.engine.start({ projectId: PROJECT });
    let pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['cr']?.status).toBe('done');
    expect(pipeline.stages['test']?.status).toBe('needs-review');

    h.tool.results.set('dev', failedResult('dev', 'DEV_RERUN_FAILED', 'dev 重跑失败'));

    await h.engine.submitDecision({
      requestId: 'd'.repeat(32),
      projectId: PROJECT,
      stageId: 'test',
      decision: { decision: 'reject', reviewer: 'qa', comment: '测试不过，打回开发', timestamp: '2026-01-01T00:00:00.000Z' },
    });

    pipeline = h.engine.getPipeline(PROJECT);
    // rejectToStepKey='dev' 生效：test 打回 → [dev..test] 整段复位 → dev 重跑 failed；
    // cr 在回退区间内被一并复位（上游 failed 停在 pending，证明未漏复位）
    expect(pipeline.stages['dev']?.status).toBe('failed');
    expect(pipeline.stages['dev']?.failure?.code).toBe('DEV_RERUN_FAILED');
    expect(pipeline.stages['cr']?.status).toBe('pending');
    expect(pipeline.stages['test']?.status).toBe('pending');
  });
});
