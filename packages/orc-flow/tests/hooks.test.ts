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
      stageId: 'develop',
      libraryRef: 'develop',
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
    h.hooks.results.set('pre:develop', { ok: false, violations: ['pre:upstream-artifacts: 上游产物缺失'] });

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['prepare']?.status).toBe('done'); // prepare 无 hooks，正常完成
    expect(pipeline.stages['develop']?.status).toBe('blocked');
    expect(pipeline.stages['develop']?.failure?.code).toBe('HOOK_PRE_BLOCKED');
    // pre hook 阻断在 executeStage 之前 → 工具未执行 develop
    expect(h.tool.calls.some((c) => c.ctx.stageId === 'develop')).toBe(false);
  });

  it('post hook 不 ok → GATE_BLOCKED（HOOK_POST_BLOCKED），工具已执行', async () => {
    const h = createHarness({ resolveTemplate: async () => TPL });
    h.config.templates.set('dlc/hooks@v1.0.0', TPL);
    h.hooks.results.set('post:develop', { ok: false, violations: ['lint:no-console: 命中 console.log'] });

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['develop']?.status).toBe('blocked');
    expect(pipeline.stages['develop']?.failure?.code).toBe('HOOK_POST_BLOCKED');
    // post hook 在 executeStage 之后 → 工具已执行 develop
    expect(h.tool.calls.some((c) => c.ctx.stageId === 'develop')).toBe(true);
  });

  it('hook 全放行 → 正常 done', async () => {
    const h = createHarness({ resolveTemplate: async () => TPL });
    h.config.templates.set('dlc/hooks@v1.0.0', TPL);

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['prepare']?.status).toBe('done');
    expect(pipeline.stages['develop']?.status).toBe('done');
  });

  it('config 无 prevHooks/postHooks → 不调 runHooks，正常 done（向后兼容）', async () => {
    const bareTpl: FlowTemplate = {
      ...TPL,
      nodes: TPL.nodes.map((n) => (n.stageId === 'develop' ? { ...n, config: undefined } : n)),
    };
    const h = createHarness({ resolveTemplate: async () => bareTpl });
    h.config.templates.set('dlc/hooks@v1.0.0', bareTpl);

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['develop']?.status).toBe('done');
    expect(h.hooks.calls.some((c) => c.stageId === 'develop')).toBe(false);
  });

  it('工具返回 NEEDS_REVIEW → 跳过 post hooks（不对待审产物做门禁）', async () => {
    const h = createHarness({ resolveTemplate: async () => TPL });
    h.config.templates.set('dlc/hooks@v1.0.0', TPL);
    // develop 返回 NEEDS_REVIEW；即使 post hook 会阻断，也因非 SUCCESS 跳过 post hooks
    h.tool.results.set('develop', { ...successResultForTest('develop'), status: 'NEEDS_REVIEW' });
    h.hooks.results.set('post:develop', { ok: false, violations: ['lint:no-console: 命中'] });

    await h.engine.start({ projectId: PROJECT });

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.stages['develop']?.status).toBe('needs-review'); // 人工把关挂起，而非被 post hook 阻断
  });
});

/**
 * B2 前置校验：transitionStage 流转 manual 阶段前先跑 prev hook 自检（查上游文档），
 * 不通过 → blocked **不流转**（HOOK_PRE_BLOCKED）；通过才继续 post hook 后置校验 → done。
 * 语义：「进入阶段一次性前置校验 + 每次流转后置校验」。
 */
describe('B2 transitionStage 前置校验（prev hooks 查上游文档）', () => {
  const TPL: FlowTemplate = {
    id: 'dlc/hooks-b2',
    version: 'v1.0.0',
    name: '前置校验测试',
    scope: 'team',
    status: 'active',
    nodes: [
      { stageId: 'prepare', libraryRef: 'prepare', dependsOn: [], optional: false, mode: 'manual' },
      {
        stageId: 'requirement',
        libraryRef: 'requirement',
        dependsOn: [{ nodeId: 'prepare', waitFor: 'all' }],
        optional: false,
        mode: 'manual',
        config: { prevHooks: ['pre:upstream-docs'], postHooks: ['post:req-doc'] },
      },
    ],
  };

  it('prev hook 不 ok（上游文档缺失）→ blocked（HOOK_PRE_BLOCKED）不流转', async () => {
    const h = createHarness({ resolveTemplate: async () => TPL, gateManualStages: true });
    h.config.templates.set('dlc/hooks-b2@v1.0.0', TPL);
    // 上游 prepare 无文档 → prev hook 自检不通过
    h.hooks.results.set('pre:requirement', { ok: false, violations: ['pre:upstream-docs: 上游文档缺失'] });

    await h.engine.start({ projectId: PROJECT });
    await h.engine.transitionStage({
      requestId: 'b'.repeat(32),
      projectId: PROJECT,
      stageId: 'prepare',
    });
    await h.engine.transitionStage({
      requestId: 'c'.repeat(32),
      projectId: PROJECT,
      stageId: 'requirement',
    });

    const p = h.engine.getPipeline(PROJECT);
    expect(p.stages['prepare']?.status).toBe('done');
    expect(p.stages['requirement']?.status).toBe('blocked'); // 前置校验不过 → 不流转
    expect(p.stages['requirement']?.failure?.code).toBe('HOOK_PRE_BLOCKED');
    // 校验历史：前置校验 block 留痕（decidedBy=hook）
    const block = await h.validationHistory.listByStage(PROJECT, 'requirement');
    expect(block[0]?.outcome).toBe('block');
    expect(block[0]?.decidedBy).toBe('hook');
    expect(block[0]?.violations).toEqual(['pre:upstream-docs: 上游文档缺失']);
  });

  it('prev hook 放行 + post hook 放行 → 正常流转 done（prev 查上游文档正文）', async () => {
    const h = createHarness({ resolveTemplate: async () => TPL, gateManualStages: true });
    h.config.templates.set('dlc/hooks-b2@v1.0.0', TPL);
    // 上游 prepare 有文档 → prev hook 自检通过（查上游文档正文）
    h.docs.documents.set('prepare', [
      { stageId: 'prepare', title: 'charter', content: '上游 charter 文档正文' },
    ]);

    await h.engine.start({ projectId: PROJECT });
    await h.engine.transitionStage({
      requestId: 'd'.repeat(32),
      projectId: PROJECT,
      stageId: 'prepare',
    });
    await h.engine.transitionStage({
      requestId: 'e'.repeat(32),
      projectId: PROJECT,
      stageId: 'requirement',
    });

    const p = h.engine.getPipeline(PROJECT);
    expect(p.stages['requirement']?.status).toBe('done');
    // prev hook 的入参 artifacts = 上游文档正文（查上游文档语义）
    const preCall = h.hooks.calls.find((c) => c.phase === 'pre' && c.stageId === 'requirement');
    expect(preCall?.input.artifacts).toEqual(['上游 charter 文档正文']);
    // 前置 + 后置校验均放行 → 单条 pass 留痕
    const pass = await h.validationHistory.listByStage(PROJECT, 'requirement');
    expect(pass[0]?.outcome).toBe('pass');
  });

  it('prev hook 放行 + post hook 不 ok → blocked（HOOK_POST_BLOCKED），后置校验每次流转执行', async () => {
    const h = createHarness({ resolveTemplate: async () => TPL, gateManualStages: true });
    h.config.templates.set('dlc/hooks-b2@v1.0.0', TPL);
    h.hooks.results.set('post:requirement', { ok: false, violations: ['post:req-doc: 缺少验收标准'] });

    await h.engine.start({ projectId: PROJECT });
    await h.engine.transitionStage({
      requestId: 'f'.repeat(32),
      projectId: PROJECT,
      stageId: 'prepare',
    });
    await h.engine.transitionStage({
      requestId: 'g'.repeat(32),
      projectId: PROJECT,
      stageId: 'requirement',
    });

    const p = h.engine.getPipeline(PROJECT);
    expect(p.stages['requirement']?.status).toBe('blocked'); // 前置校验过了，后置校验不过
    expect(p.stages['requirement']?.failure?.code).toBe('HOOK_POST_BLOCKED');
  });

  it('config 无 prevHooks → 不调 pre runHooks（向后兼容，仅 post 自检）', async () => {
    const bareTpl: FlowTemplate = {
      ...TPL,
      nodes: TPL.nodes.map((n) =>
        n.stageId === 'requirement' ? { ...n, config: { postHooks: ['post:req-doc'] } } : n,
      ),
    };
    const h = createHarness({ resolveTemplate: async () => bareTpl, gateManualStages: true });
    h.config.templates.set('dlc/hooks-b2@v1.0.0', bareTpl);

    await h.engine.start({ projectId: PROJECT });
    await h.engine.transitionStage({
      requestId: 'h'.repeat(32),
      projectId: PROJECT,
      stageId: 'prepare',
    });
    await h.engine.transitionStage({
      requestId: 'i'.repeat(32),
      projectId: PROJECT,
      stageId: 'requirement',
    });

    const p = h.engine.getPipeline(PROJECT);
    expect(p.stages['requirement']?.status).toBe('done');
    expect(h.hooks.calls.some((c) => c.phase === 'pre' && c.stageId === 'requirement')).toBe(false);
    expect(h.hooks.calls.some((c) => c.phase === 'post' && c.stageId === 'requirement')).toBe(true);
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
