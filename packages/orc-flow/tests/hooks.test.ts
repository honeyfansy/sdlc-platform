/**
 * M-HOOK-01 测试：orc-flow runStage 接 StageConfig.prevHooks / postHooks。
 * - pre hook 不 ok → GATE_BLOCKED（HOOK_PRE_BLOCKED），工具未执行（阻断在 executeStage 之前）。
 * - post hook 不 ok → GATE_BLOCKED（HOOK_POST_BLOCKED），工具已执行（阻断在 executeStage 之后）。
 * - hook 全放行 → 正常 done；config 无 hooks → 不调 runHooks（向后兼容）。
 */
import { describe, expect, it } from 'vitest';
import type { FlowTemplate } from '@dlc/contracts';
import { createHarness } from './mocks.js';

const PROJECT = 'hooks-001';

const TPL: FlowTemplate = {
  id: 'dlc/hooks',
  version: 'v1.0.0',
  name: 'hooks 测试',
  scope: 'team',
  status: 'active',
  nodes: [
    { stageId: 'prepare', libraryRef: 'prepare', dependsOn: [], optional: false, mode: 'ai' },
    {
      stageId: 'dev',
      libraryRef: 'dev',
      dependsOn: [{ nodeId: 'prepare', waitFor: 'all' }],
      optional: false,
      mode: 'ai',
      config: { prevHooks: ['pre:upstream-artifacts'], postHooks: ['lint:no-console'] },
    },
  ],
};

describe('M-HOOK-01 runStage 接 prevHooks/postHooks', () => {
  it('pre hook 不 ok → GATE_BLOCKED（HOOK_PRE_BLOCKED），工具未执行', async () => {
    const h = createHarness({ resolveTemplate: async () => TPL });
    h.config.templates.set('dlc/hooks@v1.0.0', TPL);
    h.hooks.results.set('pre:dev', { ok: false, violations: ['pre:upstream-artifacts: 上游产物缺失'] });

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['prepare']?.status).toBe('done'); // prepare 无 hooks，正常完成
    expect(pipeline.stages['dev']?.status).toBe('blocked');
    expect(pipeline.stages['dev']?.failure?.code).toBe('HOOK_PRE_BLOCKED');
    // pre hook 阻断在 executeStage 之前 → 工具未执行 dev
    expect(h.tool.calls.some((c) => c.ctx.stageId === 'dev')).toBe(false);
  });

  it('post hook 不 ok → GATE_BLOCKED（HOOK_POST_BLOCKED），工具已执行', async () => {
    const h = createHarness({ resolveTemplate: async () => TPL });
    h.config.templates.set('dlc/hooks@v1.0.0', TPL);
    h.hooks.results.set('post:dev', { ok: false, violations: ['lint:no-console: 命中 console.log'] });

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['dev']?.status).toBe('blocked');
    expect(pipeline.stages['dev']?.failure?.code).toBe('HOOK_POST_BLOCKED');
    // post hook 在 executeStage 之后 → 工具已执行 dev
    expect(h.tool.calls.some((c) => c.ctx.stageId === 'dev')).toBe(true);
  });

  it('hook 全放行 → 正常 done', async () => {
    const h = createHarness({ resolveTemplate: async () => TPL });
    h.config.templates.set('dlc/hooks@v1.0.0', TPL);

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['prepare']?.status).toBe('done');
    expect(pipeline.stages['dev']?.status).toBe('done');
  });

  it('config 无 prevHooks/postHooks → 不调 runHooks，正常 done（向后兼容）', async () => {
    const bareTpl: FlowTemplate = {
      ...TPL,
      nodes: TPL.nodes.map((n) => (n.stageId === 'dev' ? { ...n, config: undefined } : n)),
    };
    const h = createHarness({ resolveTemplate: async () => bareTpl });
    h.config.templates.set('dlc/hooks@v1.0.0', bareTpl);

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['dev']?.status).toBe('done');
    expect(h.hooks.calls.some((c) => c.stageId === 'dev')).toBe(false);
  });

  it('工具返回 NEEDS_REVIEW → 跳过 post hooks（不对待审产物做门禁）', async () => {
    const h = createHarness({ resolveTemplate: async () => TPL });
    h.config.templates.set('dlc/hooks@v1.0.0', TPL);
    // dev 返回 NEEDS_REVIEW；即使 post hook 会阻断，也因非 SUCCESS 跳过 post hooks
    h.tool.results.set('dev', { ...successResultForTest('dev'), status: 'NEEDS_REVIEW' });
    h.hooks.results.set('post:dev', { ok: false, violations: ['lint:no-console: 命中'] });

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['dev']?.status).toBe('needs-review'); // 人工把关挂起，而非被 post hook 阻断
  });
});

/** 供 NEEDS_REVIEW 用例复用的 SUCCESS 结果（避免 import mocks 的 successResult 造成循环依赖语义混淆）。 */
function successResultForTest(stageId: string) {
  return {
    status: 'SUCCESS' as const,
    artifacts: [
      {
        artifactId: `${stageId}:primary`,
        type: 'code' as const,
        stage: stageId,
        version: 'v1',
        uri: `mock://artifacts/${stageId}/v1`,
        checksum: `sha256:mock-${stageId}`,
        metaHeader: {
          type: 'code' as const,
          stage: stageId,
          generated_at: '2026-01-01T00:00:00.000Z',
          contractVersion: 'v1',
          based_on: {},
        },
      },
    ],
    metrics: { tokens: 100, durationMs: 10, retries: 0 },
  };
}
