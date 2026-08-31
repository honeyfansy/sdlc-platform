/**
 * E1/E2 打回上限测试：
 * - E1 人工裁决路径：CR 阶段 submitDecision reject（verdict=reject 的裁决路径）单独计数，
 *   超 maxCrRejects → 抛 StateGuardError 挂起人工（与回退开发次数 maxRollbacks 分开计数）。
 * - E2 resolveReworkLimits：按阶段（模板）解析上限覆盖全局默认（回退开发次数按 dev 阶段可配）。
 * 用内存 mock（createHarness），不 import 其他 orc-* 包。
 */
import { describe, expect, it } from 'vitest';
import type { FlowTemplate, StageNode } from '@dlc/contracts';
import { createHarness, needsReviewResult, successResult } from './mocks.js';

const PROJECT = 'rework-limits-001';

/** 小循环拓扑：prepare(ai) → dev(ai) → cr(ai, rejectToStepKey='dev') → test(ai, rejectToStepKey='dev')。 */
const LOOP_TEMPLATE: FlowTemplate = {
  id: 'dlc/loop',
  version: 'v1.0.0',
  name: '小循环打回上限测试',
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

/** prepare(ai) → dev(ai) → test(ai, rejectToStepKey='dev')（无 CR，测回退开发次数按 dev 可配）。 */
const ROLLBACK_TEMPLATE: FlowTemplate = {
  id: 'dlc/rollback',
  version: 'v1.0.0',
  name: '回退上限测试',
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

describe('E1 CR 打回单独计数（人工裁决路径）', () => {
  it('CR reject 超 maxCrRejects → 抛 StateGuardError 挂起人工（与回退开发次数分开计数）', async () => {
    const h = createHarness({
      resolveTemplate: async () => LOOP_TEMPLATE,
      maxCrRejects: 1,
      // 回退开发次数上限放宽：证明是 CR 打回上限先触发（分开计数）
      maxRollbacks: 5,
    });
    h.config.templates.set('dlc/loop@v1.0.0', LOOP_TEMPLATE);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('dev', successResult('dev'));
    h.tool.results.set('cr', needsReviewResult('cr')); // CR 待人工裁决
    h.tool.results.set('test', successResult('test'));

    await h.engine.start({ projectId: PROJECT });
    expect(h.engine.getPipeline(PROJECT).stages['cr']?.status).toBe('needs-review');

    // 第 1 次 reject：计数 1，未超 maxCrRejects=1 → 打回 dev 重跑（dev 重跑 done → cr 再 needs-review）
    await h.engine.submitDecision({
      requestId: 'a'.repeat(32),
      projectId: PROJECT,
      stageId: 'cr',
      decision: { decision: 'reject', reviewer: 'reviewer', comment: 'CR 不过，打回开发', timestamp: '2026-01-01T00:00:00.000Z' },
    });
    expect(h.engine.getPipeline(PROJECT).stages['cr']?.status).toBe('needs-review');

    // 第 2 次 reject：计数 2 > 1 → 抛 StateGuardError（不再打回开发，挂起人工）
    await expect(
      h.engine.submitDecision({
        requestId: 'b'.repeat(32),
        projectId: PROJECT,
        stageId: 'cr',
        decision: { decision: 'reject', reviewer: 'reviewer', comment: '又不过，继续打回', timestamp: '2026-01-01T00:00:00.000Z' },
      }),
    ).rejects.toThrow(/CR 阶段 cr 打回次数已达上限/);
    // 未发生第二次回退：dev 只执行 2 次（首跑 + 第 1 次打回重跑）
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'dev').length).toBe(2);
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'cr').length).toBe(2);
  });

  it('非 CR 阶段（test）reject 不触发 CR 计数（maxCrRejects 不影响普通打回）', async () => {
    const h = createHarness({
      resolveTemplate: async () => LOOP_TEMPLATE,
      maxCrRejects: 1,
      maxRollbacks: 5,
    });
    h.config.templates.set('dlc/loop@v1.0.0', LOOP_TEMPLATE);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('dev', successResult('dev'));
    h.tool.results.set('cr', successResult('cr'));
    h.tool.results.set('test', needsReviewResult('test'));

    await h.engine.start({ projectId: PROJECT });
    expect(h.engine.getPipeline(PROJECT).stages['test']?.status).toBe('needs-review');

    // test reject 打回 dev（不触发 CR 计数）：连续 2 次均成功（受 maxRollbacks=5 兜底）
    for (let i = 0; i < 2; i += 1) {
      await h.engine.submitDecision({
        requestId: `${'c'.repeat(31)}${i}`,
        projectId: PROJECT,
        stageId: 'test',
        decision: { decision: 'reject', reviewer: 'qa', comment: '测试不过，打回开发', timestamp: '2026-01-01T00:00:00.000Z' },
      });
      expect(h.engine.getPipeline(PROJECT).stages['test']?.status).toBe('needs-review');
    }
  });
});

describe('E2 resolveReworkLimits 按阶段（模板）解析上限', () => {
  it('dev 阶段 maxRollbacks 按模板解析覆盖全局默认（回退开发次数按 dev 可配）', async () => {
    const h = createHarness({
      resolveTemplate: async () => ROLLBACK_TEMPLATE,
      // 全局 maxRollbacks 放宽到 5，模板侧 dev 解析为 1 → 第 2 次回退即超限
      maxRollbacks: 5,
      resolveReworkLimits: (stageId) => (stageId === 'dev' ? { maxRollbacks: 1 } : undefined),
    });
    h.config.templates.set('dlc/rollback@v1.0.0', ROLLBACK_TEMPLATE);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('dev', successResult('dev'));
    h.tool.results.set('test', needsReviewResult('test'));

    await h.engine.start({ projectId: PROJECT });
    expect(h.engine.getPipeline(PROJECT).stages['test']?.status).toBe('needs-review');

    // 第 1 次 request-changes：dev 回退 1 次（≤ 模板解析的 1）→ 成功
    await h.engine.submitDecision({
      requestId: 'd'.repeat(32),
      projectId: PROJECT,
      stageId: 'test',
      decision: { decision: 'request-changes', reviewer: 'qa', comment: '回开发', timestamp: '2026-01-01T00:00:00.000Z' },
    });
    expect(h.engine.getPipeline(PROJECT).stages['test']?.status).toBe('needs-review');

    // 第 2 次 request-changes：dev 回退 2 次 > 模板解析的 1 → 抛 StateGuardError（非全局 5）
    await expect(
      h.engine.submitDecision({
        requestId: 'e'.repeat(32),
        projectId: PROJECT,
        stageId: 'test',
        decision: { decision: 'request-changes', reviewer: 'qa', comment: '又回开发', timestamp: '2026-01-01T00:00:00.000Z' },
      }),
    ).rejects.toThrow(/阶段 dev 回退次数已达上限 1/);
  });

  it('resolveReworkLimits 返回 undefined → 走引擎全局默认（向后兼容）', async () => {
    const h = createHarness({
      resolveTemplate: async () => ROLLBACK_TEMPLATE,
      maxRollbacks: 1,
      resolveReworkLimits: () => undefined, // 无覆盖 → 全局 maxRollbacks=1
    });
    h.config.templates.set('dlc/rollback@v1.0.0', ROLLBACK_TEMPLATE);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('dev', successResult('dev'));
    h.tool.results.set('test', needsReviewResult('test'));

    await h.engine.start({ projectId: PROJECT });

    await h.engine.submitDecision({
      requestId: 'f'.repeat(32),
      projectId: PROJECT,
      stageId: 'test',
      decision: { decision: 'request-changes', reviewer: 'qa', comment: '回开发', timestamp: '2026-01-01T00:00:00.000Z' },
    });
    await expect(
      h.engine.submitDecision({
        requestId: 'g'.repeat(32),
        projectId: PROJECT,
        stageId: 'test',
        decision: { decision: 'request-changes', reviewer: 'qa', comment: '又回开发', timestamp: '2026-01-01T00:00:00.000Z' },
      }),
    ).rejects.toThrow(/阶段 dev 回退次数已达上限 1/);
  });
});
