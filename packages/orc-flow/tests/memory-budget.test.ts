/**
 * ADR-015 P1 补齐：内存引擎（orc-flow）token 预算熔断（阶段级结算）。
 * 与 worker workflow-budget 同口径：
 *  - 阶段结算后累计 tokens > 上限 → 整条 aborted.by='budget'，未开始阶段 PIPELINE_ABORTED（不可重试）；
 *  - 预算边界（等于上限）不熔断；
 *  - 未设上限 = 永不熔断。
 */
import { describe, expect, it } from 'vitest';
import type { FlowTemplate } from '@dlc/contracts';
import { createHarness, successResult } from './mocks.js';

const PROJECT = 'memory-budget-001';

const TPL: FlowTemplate = {
  id: 'dlc/memory-budget',
  version: 'v1.0.0',
  name: 'memory budget 测试',
  scope: 'team',
  status: 'active',
  nodes: [
    { stageId: 'prepare', libraryRef: 'prepare', dependsOn: [], optional: false, mode: 'ai' },
    {
      stageId: 'develop',
      libraryRef: 'develop',
      dependsOn: [{ nodeId: 'prepare', waitFor: 'all' }],
      optional: false,
      mode: 'ai',
    },
  ],
};

describe('ADR-015 P1 内存引擎 token 预算熔断', () => {
  it('首阶段超限：后续阶段不执行，整条按 budget 收口', async () => {
    const h = createHarness({ resolveTemplate: async () => TPL, tokenBudget: 50 });
    h.config.templates.set(`${TPL.id}@${TPL.version}`, TPL);
    h.tool.results.set('prepare', successResult('prepare')); // metrics.tokens = 100
    h.tool.results.set('develop', successResult('develop'));

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.aborted?.by).toBe('budget');
    expect(pipeline.aborted?.reason).toContain('预算');
    expect(pipeline.stages['prepare']?.status).toBe('done');
    expect(pipeline.stages['develop']?.status).toBe('failed');
    expect(pipeline.stages['develop']?.failure).toMatchObject({
      code: 'PIPELINE_ABORTED',
      retryable: false,
    });
    expect(h.tool.calls.map((c) => c.ctx.stageId)).toEqual(['prepare']);
  });

  it('预算边界（等于上限）不熔断：继续执行后续阶段', async () => {
    const h = createHarness({ resolveTemplate: async () => TPL, tokenBudget: 100 });
    h.config.templates.set(`${TPL.id}@${TPL.version}`, TPL);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('develop', successResult('develop'));

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['prepare']?.status).toBe('done');
    expect(pipeline.stages['develop']?.status).toBe('done');
    // 第二阶段后累计 200 > 100 才熔断（两阶段均终态保留结果）
    expect(pipeline.aborted?.by).toBe('budget');
    expect(h.tool.calls.map((c) => c.ctx.stageId)).toEqual(['prepare', 'develop']);
  });

  it('未设上限 = 永不熔断', async () => {
    const h = createHarness({ resolveTemplate: async () => TPL });
    h.config.templates.set(`${TPL.id}@${TPL.version}`, TPL);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('develop', successResult('develop'));

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.aborted).toBeUndefined();
    expect(pipeline.stages['prepare']?.status).toBe('done');
    expect(pipeline.stages['develop']?.status).toBe('done');
  });
});
