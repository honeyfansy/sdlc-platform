/**
 * 门控调度测试（阶段 2）：gateManualStages=true 时，manual 阶段不自动 advance，
 * 停在 pending 等「上传文档 + transitionStage 手动流转」；ai 阶段仍自动。
 */
import { describe, expect, it } from 'vitest';
import type { FlowTemplate } from '@dlc/contracts';
import { createHarness } from './mocks.js';

const PROJECT = 'gate-manual-001';

const TPL: FlowTemplate = {
  id: 'dlc/gate-manual',
  version: 'v1.0.0',
  name: '门控测试',
  scope: 'team',
  status: 'active',
  nodes: [
    { stageId: 'prepare', libraryRef: 'prepare', dependsOn: [], optional: false, mode: 'manual' },
    {
      stageId: 'develop',
      libraryRef: 'develop',
      dependsOn: [{ nodeId: 'prepare', waitFor: 'all' }],
      optional: false,
      mode: 'ai',
    },
  ],
};

describe('门控调度（gateManualStages=true）', () => {
  it('manual 阶段不自动 advance，停在 pending；transitionStage 后推进下游 ai 阶段', async () => {
    const h = createHarness({ resolveTemplate: async () => TPL, gateManualStages: true });
    h.config.templates.set('dlc/gate-manual@v1.0.0', TPL);

    await h.engine.start({ projectId: PROJECT });

    let p = h.engine.getPipeline(PROJECT);
    expect(p.stages['prepare']?.status).toBe('pending'); // manual 不自动跑
    expect(p.stages['develop']?.status).toBe('pending'); // prepare 未 done，develop 不 ready

    // 手动流转 prepare
    await h.engine.transitionStage({
      requestId: 'a'.repeat(32),
      projectId: PROJECT,
      stageId: 'prepare',
    });

    p = h.engine.getPipeline(PROJECT);
    expect(p.stages['prepare']?.status).toBe('done');
    expect(p.stages['develop']?.status).toBe('done'); // advance 自动推进 develop（ai）
  });

  it('transitionStage 对 ai 阶段抛错（门控只针对 manual 阶段）', async () => {
    const h = createHarness({ resolveTemplate: async () => TPL, gateManualStages: true });
    h.config.templates.set('dlc/gate-manual@v1.0.0', TPL);
    await h.engine.start({ projectId: PROJECT });

    await expect(
      h.engine.transitionStage({ requestId: 'b'.repeat(32), projectId: PROJECT, stageId: 'develop' }),
    ).rejects.toThrow(/仅允许 manual 阶段/);
  });

  it('transitionStage 对非 pending 阶段抛错', async () => {
    const h = createHarness({ resolveTemplate: async () => TPL, gateManualStages: true });
    h.config.templates.set('dlc/gate-manual@v1.0.0', TPL);
    await h.engine.start({ projectId: PROJECT });

    await h.engine.transitionStage({
      requestId: 'c'.repeat(32),
      projectId: PROJECT,
      stageId: 'prepare',
    });
    // 已 done，再次流转 → 抛错
    await expect(
      h.engine.transitionStage({ requestId: 'd'.repeat(32), projectId: PROJECT, stageId: 'prepare' }),
    ).rejects.toThrow(/仅允许 pending 阶段/);
  });

  it('gateManualStages 默认 false：manual 阶段也自动跑（向后兼容）', async () => {
    const h = createHarness({ resolveTemplate: async () => TPL });
    h.config.templates.set('dlc/gate-manual@v1.0.0', TPL);

    await h.engine.start({ projectId: PROJECT });

    const p = h.engine.getPipeline(PROJECT);
    expect(p.stages['prepare']?.status).toBe('done'); // 默认全自动
    expect(p.stages['develop']?.status).toBe('done');
  });
});
