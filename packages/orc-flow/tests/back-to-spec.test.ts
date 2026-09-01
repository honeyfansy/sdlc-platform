/**
 * back-to-spec 测试：不可重试失败（retryable=false）→ back-to-spec-pending 挂起，
 * Spec 修订人 approve 回流重做 / reject 终止（G-03 失败分级重试 + back_to_spec）。
 */
import { describe, expect, it } from 'vitest';
import type { FlowTemplate, StageResult } from '@dlc/contracts';
import { createHarness, successResult } from './mocks.js';

const PROJECT = 'bts-001';

const TPL: FlowTemplate = {
  id: 'dlc/bts',
  version: 'v1.0.0',
  name: 'back-to-spec 测试',
  scope: 'team',
  status: 'active',
  nodes: [
    { stageId: 'prepare', libraryRef: 'prepare', dependsOn: [], optional: false, mode: 'ai' },
    { stageId: 'develop', libraryRef: 'develop', dependsOn: [{ nodeId: 'prepare', waitFor: 'all' }], optional: false, mode: 'ai' },
  ],
};

const NON_RETRYABLE_FAIL: StageResult = {
  status: 'FAILED',
  artifacts: [],
  failure: { code: 'SPEC_GAP', reason: '需求描述不清，回 Spec', retryable: false },
  metrics: { tokens: 0, durationMs: 0, retries: 0 },
};

describe('back-to-spec（不可重试失败挂起 + 拍板）', () => {
  it('不可重试失败 → back-to-spec-pending；approve 回流重做成功', async () => {
    const h = createHarness({ resolveTemplate: async () => TPL });
    h.config.templates.set('dlc/bts@v1.0.0', TPL);
    h.tool.results.set('prepare', NON_RETRYABLE_FAIL);
    h.tool.results.set('develop', successResult('develop'));

    await h.engine.start({ projectId: PROJECT });

    // prepare 不可重试失败 → 挂起 back-to-spec-pending（而非 failed）
    let pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['prepare']?.status).toBe('back-to-spec-pending');
    expect(pipeline.stages['develop']?.status).toBe('pending');

    // Spec 修订人拍板 approve → 回流重做（prepare 改为成功重跑 → done → develop done）
    h.tool.results.set('prepare', successResult('prepare'));
    await h.engine.submitDecision({
      requestId: 'a'.repeat(32),
      projectId: PROJECT,
      stageId: 'prepare',
      decision: { decision: 'approve', reviewer: 'spec-owner', timestamp: '2026-01-01T00:00:00.000Z' },
    });

    pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['prepare']?.status).toBe('done');
    expect(pipeline.stages['develop']?.status).toBe('done');
  });

  it('不可重试失败 → back-to-spec-pending；reject 终止 → failed', async () => {
    const h = createHarness({ resolveTemplate: async () => TPL });
    h.config.templates.set('dlc/bts@v1.0.0', TPL);
    h.tool.results.set('prepare', NON_RETRYABLE_FAIL);
    h.tool.results.set('develop', successResult('develop'));

    await h.engine.start({ projectId: PROJECT });
    expect(h.engine.getPipeline(PROJECT).stages['prepare']?.status).toBe('back-to-spec-pending');

    await h.engine.submitDecision({
      requestId: 'b'.repeat(32),
      projectId: PROJECT,
      stageId: 'prepare',
      decision: { decision: 'reject', reviewer: 'spec-owner', comment: '终止', timestamp: '2026-01-01T00:00:00.000Z' },
    });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['prepare']?.status).toBe('failed');
  });
});
