/**
 * rejectToStepKey 回退阶段点测试：test 打回 → 回退到 dev（跳过 code-review），
 * 而非仅重做当前阶段。用内存 mock（createHarness），不 import 其他 orc-* 包。
 */
import { describe, expect, it } from 'vitest';
import type { FlowTemplate } from '@dlc/contracts';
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
