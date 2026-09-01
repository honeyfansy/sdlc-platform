/**
 * E1/E2 打回上限测试：
 * - E1 人工裁决路径：code-review 阶段 submitDecision reject（verdict=reject 的裁决路径）单独计数，
 *   超 maxCrRejects → 抛 StateGuardError 挂起人工（与回退开发次数 maxRollbacks 分开计数）。
 * - E2 resolveReworkLimits：按阶段（模板）解析上限覆盖全局默认（回退开发次数按 develop 阶段可配）。
 * 用内存 mock（createHarness），不 import 其他 orc-* 包。
 */
import { describe, expect, it } from 'vitest';
import type { FlowTemplate } from '@dlc/contracts';
import { createHarness, needsReviewResult, successResult } from './mocks.js';

const PROJECT = 'rework-limits-001';

/** 小循环拓扑：prepare(ai) → develop(ai) → code-review(ai, rejectToStepKey='develop') → test(ai, rejectToStepKey='develop')。 */
const LOOP_TEMPLATE: FlowTemplate = {
  id: 'dlc/loop',
  version: 'v1.0.0',
  name: '小循环打回上限测试',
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

/** prepare(ai) → develop(ai) → test(ai, rejectToStepKey='develop')（无 code-review，测回退开发次数按 develop 可配）。 */
const ROLLBACK_TEMPLATE: FlowTemplate = {
  id: 'dlc/rollback',
  version: 'v1.0.0',
  name: '回退上限测试',
  scope: 'team',
  status: 'active',
  nodes: [
    { stageId: 'prepare', libraryRef: 'prepare', dependsOn: [], optional: false, mode: 'ai' },
    { stageId: 'develop', libraryRef: 'develop', dependsOn: [{ nodeId: 'prepare', waitFor: 'all' }], optional: false, mode: 'ai' },
    {
      stageId: 'test',
      libraryRef: 'test',
      dependsOn: [{ nodeId: 'develop', waitFor: 'all' }],
      optional: false,
      mode: 'ai',
      rejectToStepKey: 'develop',
    },
  ],
};

describe('E1 CR 打回单独计数（人工裁决路径）', () => {
  it('code-review reject 超 maxCrRejects → 抛 StateGuardError 挂起人工（与回退开发次数分开计数）', async () => {
    const h = createHarness({
      resolveTemplate: async () => LOOP_TEMPLATE,
      maxCrRejects: 1,
      // 回退开发次数上限放宽：证明是 code-review 打回上限先触发（分开计数）
      maxRollbacks: 5,
    });
    h.config.templates.set('dlc/loop@v1.0.0', LOOP_TEMPLATE);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('develop', successResult('develop'));
    h.tool.results.set('code-review', needsReviewResult('code-review')); // code-review 待人工裁决
    h.tool.results.set('test', successResult('test'));

    await h.engine.start({ projectId: PROJECT });
    expect(h.engine.getPipeline(PROJECT).stages['code-review']?.status).toBe('needs-review');

    // 第 1 次 reject：计数 1，未超 maxCrRejects=1 → 打回 develop 重跑（develop 重跑 done → code-review 再 needs-review）
    await h.engine.submitDecision({
      requestId: 'a'.repeat(32),
      projectId: PROJECT,
      stageId: 'code-review',
      decision: { decision: 'reject', reviewer: 'reviewer', comment: 'CR 不过，打回开发', timestamp: '2026-01-01T00:00:00.000Z' },
    });
    expect(h.engine.getPipeline(PROJECT).stages['code-review']?.status).toBe('needs-review');

    // 第 2 次 reject：计数 2 > 1 → 抛 StateGuardError（不再打回开发，挂起人工）
    await expect(
      h.engine.submitDecision({
        requestId: 'b'.repeat(32),
        projectId: PROJECT,
        stageId: 'code-review',
        decision: { decision: 'reject', reviewer: 'reviewer', comment: '又不过，继续打回', timestamp: '2026-01-01T00:00:00.000Z' },
      }),
    ).rejects.toThrow(/CR 阶段 code-review 打回次数已达上限/);
    // 未发生第二次回退：develop 只执行 2 次（首跑 + 第 1 次打回重跑）
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'develop').length).toBe(2);
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'code-review').length).toBe(2);
  });

  it('非 code-review 阶段（test）reject 不触发 code-review 打回计数（maxCrRejects 不影响普通打回）', async () => {
    const h = createHarness({
      resolveTemplate: async () => LOOP_TEMPLATE,
      maxCrRejects: 1,
      maxRollbacks: 5,
    });
    h.config.templates.set('dlc/loop@v1.0.0', LOOP_TEMPLATE);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('develop', successResult('develop'));
    h.tool.results.set('code-review', successResult('code-review'));
    h.tool.results.set('test', needsReviewResult('test'));

    await h.engine.start({ projectId: PROJECT });
    expect(h.engine.getPipeline(PROJECT).stages['test']?.status).toBe('needs-review');

    // test reject 打回 develop（不触发 code-review 打回计数）：连续 2 次均成功（受 maxRollbacks=5 兜底）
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
  it('develop 阶段 maxRollbacks 按模板解析覆盖全局默认（回退开发次数按 develop 可配）', async () => {
    const h = createHarness({
      resolveTemplate: async () => ROLLBACK_TEMPLATE,
      // 全局 maxRollbacks 放宽到 5，模板侧 develop 解析为 1 → 第 2 次回退即超限
      maxRollbacks: 5,
      resolveReworkLimits: (stageId) => (stageId === 'develop' ? { maxRollbacks: 1 } : undefined),
    });
    h.config.templates.set('dlc/rollback@v1.0.0', ROLLBACK_TEMPLATE);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('develop', successResult('develop'));
    h.tool.results.set('test', needsReviewResult('test'));

    await h.engine.start({ projectId: PROJECT });
    expect(h.engine.getPipeline(PROJECT).stages['test']?.status).toBe('needs-review');

    // 第 1 次 request-changes：develop 回退 1 次（≤ 模板解析的 1）→ 成功
    await h.engine.submitDecision({
      requestId: 'd'.repeat(32),
      projectId: PROJECT,
      stageId: 'test',
      decision: { decision: 'request-changes', reviewer: 'qa', comment: '回开发', timestamp: '2026-01-01T00:00:00.000Z' },
    });
    expect(h.engine.getPipeline(PROJECT).stages['test']?.status).toBe('needs-review');

    // 第 2 次 request-changes：develop 回退 2 次 > 模板解析的 1 → 抛 StateGuardError（非全局 5）
    await expect(
      h.engine.submitDecision({
        requestId: 'e'.repeat(32),
        projectId: PROJECT,
        stageId: 'test',
        decision: { decision: 'request-changes', reviewer: 'qa', comment: '又回开发', timestamp: '2026-01-01T00:00:00.000Z' },
      }),
    ).rejects.toThrow(/阶段 develop 回退次数已达上限 1/);
  });

  it('resolveReworkLimits 返回 undefined → 走引擎全局默认（向后兼容）', async () => {
    const h = createHarness({
      resolveTemplate: async () => ROLLBACK_TEMPLATE,
      maxRollbacks: 1,
      resolveReworkLimits: () => undefined, // 无覆盖 → 全局 maxRollbacks=1
    });
    h.config.templates.set('dlc/rollback@v1.0.0', ROLLBACK_TEMPLATE);
    h.tool.results.set('prepare', successResult('prepare'));
    h.tool.results.set('develop', successResult('develop'));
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
    ).rejects.toThrow(/阶段 develop 回退次数已达上限 1/);
  });
});
