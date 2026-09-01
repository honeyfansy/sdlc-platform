/**
 * G-13 No blind merge（WBS 4.5）单测：禁止不看门禁结果直接合并。
 *
 * 语义：配置了门禁（cfg.gates.length > 0）的阶段，SUCCESS 落 done（promote/merge）前
 * 必须已有明确门禁结论（gateReport.decision 为 pass/flag；block 已由 GATE_BLOCKED 提前拦截）。
 * 门禁缺失 / 结论不明（decision=undefined 等异常）→ 不落 done，改 blocked
 * （failure.code=NO_BLIND_MERGE）；无门禁阶段（cfg.gates.length === 0）不受影响，直接 done。
 *
 * 全部用内存 mock（tests/mocks.ts），不 import 其他 orc-* 包、不起真实服务。
 */
import { describe, expect, it } from 'vitest';
import type { FlowTemplate, GateReport } from '@dlc/contracts';
import { createHarness, successResult } from './mocks.js';

const PROJECT = 'pkg-nbm';

/** 带门禁配置的模板：requirement 无门禁；develop 按需注入 config（gates 等）。 */
function gatedTemplate(devConfig?: FlowTemplate['nodes'][number]['config']): FlowTemplate {
  return {
    id: 'dlc/gated-flow',
    version: 'v1.0.0',
    name: 'gated',
    scope: 'global',
    status: 'active',
    nodes: [
      { stageId: 'requirement', libraryRef: 'requirement', dependsOn: [], optional: false, mode: 'manual' },
      {
        stageId: 'develop',
        libraryRef: 'develop',
        dependsOn: [{ nodeId: 'requirement', waitFor: 'all' }],
        optional: false,
        mode: 'ai',
        config: devConfig,
      },
    ],
  };
}

/** 门禁结论不明（decision=undefined，异常/未审阅）的门禁报告。 */
function blindGateReport(): GateReport {
  return { decision: undefined as unknown as GateReport['decision'], decidedBy: 'l1' };
}

describe('G-13 No blind merge（禁止不看门禁结果直接合并）', () => {
  it('配置门禁 + SUCCESS 但 gateReport.decision=undefined（结论不明）→ blocked/NO_BLIND_MERGE，不落 done', async () => {
    const tpl = gatedTemplate({ gates: { l1: { schema: 'meta-header.schema.json' } } });
    const h = createHarness({ resolveTemplate: async () => tpl });
    h.config.templates.set('dlc/gated-flow@v1.0.0', tpl);
    // 工具直接返回带门禁报告的结果，但 decision 未给出（异常：门禁结论不明）
    h.tool.results.set('develop', { ...successResult('develop'), gateReport: blindGateReport() });

    await h.engine.start({ projectId: PROJECT });

    const dev = h.engine.getPipeline(PROJECT).stages.develop;
    expect(dev?.status).toBe('blocked');
    expect(dev?.failure?.code).toBe('NO_BLIND_MERGE');
    expect(dev?.failure?.reason).toContain('禁止直接合并');
    expect(dev?.failure?.retryable).toBe(true);
    // 盲合并被拦：产物引用未落库（与 GATE_BLOCKED 一致，产物在 done 时才记录）
    expect(dev?.artifacts).toEqual([]);
  });

  it('无门禁阶段（cfg.gates.length === 0）不受影响：即便 gateReport 结论不明也直接 done', async () => {
    const tpl = gatedTemplate(); // develop 无 config.gates → mergeAndLock 得 gates: []
    const h = createHarness({ resolveTemplate: async () => tpl });
    h.config.templates.set('dlc/gated-flow@v1.0.0', tpl);
    h.tool.results.set('develop', { ...successResult('develop'), gateReport: blindGateReport() });

    await h.engine.start({ projectId: PROJECT });

    expect(h.engine.getPipeline(PROJECT).stages.develop?.status).toBe('done');
  });

  it('配置门禁 + gateReport.decision=pass（已审阅放行）→ 正常 done', async () => {
    const tpl = gatedTemplate({ gates: { l1: { schema: 'meta-header.schema.json' } } });
    const h = createHarness({ resolveTemplate: async () => tpl });
    h.config.templates.set('dlc/gated-flow@v1.0.0', tpl);
    h.tool.results.set('develop', {
      ...successResult('develop'),
      gateReport: { decision: 'pass', decidedBy: 'l1' },
    });

    await h.engine.start({ projectId: PROJECT });

    expect(h.engine.getPipeline(PROJECT).stages.develop?.status).toBe('done');
  });

  it('配置门禁 + gateReport.decision=flag（标记风险但放行）→ 正常 done', async () => {
    const tpl = gatedTemplate({ gates: { l1: { schema: 'meta-header.schema.json' } } });
    const h = createHarness({ resolveTemplate: async () => tpl });
    h.config.templates.set('dlc/gated-flow@v1.0.0', tpl);
    h.tool.results.set('develop', {
      ...successResult('develop'),
      gateReport: { decision: 'flag', decidedBy: 'l3' },
    });

    await h.engine.start({ projectId: PROJECT });

    expect(h.engine.getPipeline(PROJECT).stages.develop?.status).toBe('done');
  });

  it('配置门禁 + 结果未带 gateReport → 引擎跑 GateChain 得出 pass → 正常 done（链路径不受断言影响）', async () => {
    const tpl = gatedTemplate({ gates: { l1: { schema: 'meta-header.schema.json' } } });
    const h = createHarness({ resolveTemplate: async () => tpl });
    h.config.templates.set('dlc/gated-flow@v1.0.0', tpl);
    // 不设 develop 结果 → 默认 successResult（无 gateReport）→ applyResult 跑 MemoryGateChain 返回 pass
    await h.engine.start({ projectId: PROJECT });

    expect(h.engine.getPipeline(PROJECT).stages.develop?.status).toBe('done');
    expect(h.gate.runs.some((r) => r.stageId === 'develop')).toBe(true);
  });

  it('NO_BLIND_MERGE blocked → retry-stage（门禁结论修复为 pass）→ done', async () => {
    const tpl = gatedTemplate({ gates: { l1: { schema: 'meta-header.schema.json' } } });
    const h = createHarness({ resolveTemplate: async () => tpl });
    h.config.templates.set('dlc/gated-flow@v1.0.0', tpl);
    h.tool.results.set('develop', { ...successResult('develop'), gateReport: blindGateReport() });

    await h.engine.start({ projectId: PROJECT });
    expect(h.engine.getPipeline(PROJECT).stages.develop?.status).toBe('blocked');

    // 人工确认门禁后修复报告 → 重跑放行（NO_BLIND_MERGE 为 retryable）
    h.tool.results.set('develop', {
      ...successResult('develop'),
      gateReport: { decision: 'pass', decidedBy: 'l1' },
    });
    await h.engine.retryStage({ requestId: 'nbm-retry-1', projectId: PROJECT, stageId: 'develop' });

    const dev = h.engine.getPipeline(PROJECT).stages.develop;
    expect(dev?.status).toBe('done');
    expect(dev?.failure?.attempts).toBe(2); // blocked 记 1 → retry 递增
  });
});
