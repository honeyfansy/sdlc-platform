/**
 * manual（人机）阶段 L1/L2/L3 门禁接入测试（M1）：
 * 阶段模板配置 gates 后，transitionStage 把本阶段上传文档派生为 ArtifactRef，
 * 经 GateChain 责任链判定：block → 阻断流转；pass/flag → 放行并把派生产物落为阶段产物。
 */
import { describe, expect, it } from 'vitest';
import type { FlowTemplate } from '@dlc/contracts';
import { createHarness } from './mocks.js';

const PROJECT = 'gate-manual-l123';

function tpl(gates: NonNullable<FlowTemplate['nodes'][number]['config']>['gates']): FlowTemplate {
  return {
    id: 'dlc/gate-manual-l123',
    version: 'v1.0.0',
    name: '人机阶段门禁',
    scope: 'team',
    status: 'active',
    nodes: [
      {
        stageId: 'prepare',
        libraryRef: 'prepare',
        dependsOn: [],
        optional: false,
        mode: 'manual',
        config: { gates },
      },
      {
        stageId: 'develop',
        libraryRef: 'develop',
        dependsOn: [{ nodeId: 'prepare', waitFor: 'all' }],
        optional: false,
        mode: 'ai',
      },
    ],
  };
}

describe('transitionStage：manual 阶段真 L1/L2/L3 门禁', () => {
  it('gates 配置 → 文档派生 ArtifactRef 跑 GateChain，pass 放行并把产物落为阶段产物', async () => {
    const gates = { l2: { rules: ['required-artifact-types:doc'] } };
    const h = createHarness({ resolveTemplate: async () => tpl(gates), gateManualStages: true });
    h.config.templates.set('dlc/gate-manual-l123@v1.0.0', tpl(gates));
    h.docs.documents.set('prepare', [{ stageId: 'prepare', title: 'charter.md', content: 'hello' }]);

    await h.engine.start({ projectId: PROJECT });
    await h.engine.transitionStage({ requestId: 'a'.repeat(32), projectId: PROJECT, stageId: 'prepare' });

    // GateChain 收到派生产物与门禁配置（只关注 manual 阶段 prepare 的这次）
    const prepareRuns = h.gate.runs.filter((r) => r.stageId === 'prepare');
    expect(prepareRuns).toHaveLength(1);
    const run = prepareRuns[0]!;
    expect(run.stageConfig.gates).toHaveLength(1);
    expect(run.artifacts).toHaveLength(1);
    expect(run.artifacts[0]!.type).toBe('doc');
    expect(run.artifacts[0]!.checksum).toHaveLength(64);

    const p = h.engine.getPipeline(PROJECT);
    expect(p.stages['prepare']?.status).toBe('done');
    expect(p.stages['develop']?.status).toBe('done'); // 放行后推进下游
  });

  it('GateChain block → 阻断流转，不推进下游', async () => {
    const gates = { l2: { rules: ['required-artifact-types:doc'] } };
    const h = createHarness({ resolveTemplate: async () => tpl(gates), gateManualStages: true });
    h.config.templates.set('dlc/gate-manual-l123@v1.0.0', tpl(gates));
    h.docs.documents.set('prepare', [{ stageId: 'prepare', title: 'charter.md', content: 'hello' }]);
    h.gate.decisions.set(`${PROJECT}:prepare`, 'block');

    await h.engine.start({ projectId: PROJECT });
    await h.engine.transitionStage({ requestId: 'b'.repeat(32), projectId: PROJECT, stageId: 'prepare' });

    const p = h.engine.getPipeline(PROJECT);
    expect(p.stages['prepare']?.status).toBe('blocked');
    expect(p.stages['develop']?.status).toBe('pending'); // 未推进

    const records = await h.validationHistory.listByStage(PROJECT, 'prepare');
    expect(records.some((r) => r.outcome === 'block' && r.decidedBy === 'l2')).toBe(true);
  });

  it('无 gates 配置 → 走旧行为（不跑 GateChain，artifacts 空）', async () => {
    const h = createHarness({ resolveTemplate: async () => tpl(undefined), gateManualStages: true });
    h.config.templates.set('dlc/gate-manual-l123@v1.0.0', tpl(undefined));

    await h.engine.start({ projectId: PROJECT });
    await h.engine.transitionStage({ requestId: 'c'.repeat(32), projectId: PROJECT, stageId: 'prepare' });

    expect(h.gate.runs.filter((r) => r.stageId === 'prepare')).toHaveLength(0);
    const p = h.engine.getPipeline(PROJECT);
    expect(p.stages['prepare']?.status).toBe('done');
  });
});
