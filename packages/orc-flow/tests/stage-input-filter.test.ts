/**
 * 缺口⑥ 测试：下游阶段「按需附带上游产物」（产物类型粒度）。
 *
 * 背景：下游阶段「附带哪些上游产物」在模板里配死（不是运行时勾选，小循环自动跑）；
 * 引擎原本「依赖阶段的所有产物一股脑塞给下游」（stageInputs 全量收集）。
 * MVP 方案：StageConfigOverride 无「需要的上游产物类型」字段且契约冻结中（零 schema
 * 变更），改用注入的纯函数 resolveStageInputFilter(stageId) => string[] | undefined
 * 返回该阶段需要的上游产物 type 白名单，buildStageContext 只保留 type ∈ 白名单 的产物；
 * undefined / 空数组 = 全量附带（向后兼容）。
 *
 * 用例：
 *  - 注入 filter（test 只要 ['code']）→ test 的 stageInputs 只含 code，剔除 req-doc/arch-doc；
 *  - 无 filter（默认 undefined）→ 全量附带（向后兼容）；
 *  - filter 返回空数组 [] → 等同未注入，全量附带（向后兼容）。
 */
import { describe, expect, it } from 'vitest';
import type { FlowTemplate } from '@dlc/contracts';
import { createHarness, type Harness } from './mocks.js';

const PROJECT = 'input-filter-001';

/**
 * 拓扑：requirement(req-doc) → architecture(arch-doc) → develop(code) → test。
 * test 同时依赖 develop(code) + requirement(req-doc) + architecture(arch-doc)：
 * 便于断言「只要 code，剔除 req-doc/arch-doc」与「无 filter 全量附带」。
 */
const TPL: FlowTemplate = {
  id: 'dlc/input-filter',
  version: 'v1.0.0',
  name: 'input-filter',
  scope: 'team',
  status: 'active',
  nodes: [
    { stageId: 'requirement', libraryRef: 'requirement', dependsOn: [], optional: false, mode: 'ai' },
    {
      stageId: 'architecture',
      libraryRef: 'architecture',
      dependsOn: [{ nodeId: 'requirement', waitFor: 'all' }],
      optional: false,
      mode: 'ai',
    },
    {
      stageId: 'develop',
      libraryRef: 'develop',
      dependsOn: [{ nodeId: 'architecture', waitFor: 'all' }],
      optional: false,
      mode: 'ai',
    },
    {
      stageId: 'test',
      libraryRef: 'test',
      dependsOn: [
        { nodeId: 'develop', waitFor: 'all' },
        { nodeId: 'requirement', waitFor: 'all' },
        { nodeId: 'architecture', waitFor: 'all' },
      ],
      optional: false,
      mode: 'ai',
    },
  ],
};

/** test 阶段的最后一次执行上下文（stageInputs 断言用）。 */
function lastTestCall(h: Harness) {
  return [...h.tool.calls].reverse().find((c) => c.ctx.stageId === 'test');
}

function inputTypes(h: Harness): string[] {
  const call = lastTestCall(h);
  expect(call, 'test 应被执行').toBeDefined();
  return call!.ctx.stageInputs.map((a) => a.type).sort();
}

describe('缺口⑥：下游按需附带上游产物（产物类型粒度）', () => {
  it('注入 filter（test 只要 ["code"]）：stageInputs 只含 code，剔除 req-doc/arch-doc', async () => {
    const h = createHarness({
      resolveTemplate: async () => TPL,
      resolveStageInputFilter: (stageId) => (stageId === 'test' ? ['code'] : undefined),
    });
    h.config.templates.set('dlc/input-filter@v1.0.0', TPL);
    await h.engine.start({ projectId: PROJECT });

    // 全流程跑通（筛选不阻断调度）
    expect(h.engine.getPipeline(PROJECT).stages.test?.status).toBe('done');
    // develop 的 code 已附带，req-doc/arch-doc 被剔除
    expect(inputTypes(h)).toEqual(['code']);
  });

  it('无 filter（默认 undefined）：全量附带（向后兼容）', async () => {
    const h = createHarness({ resolveTemplate: async () => TPL });
    h.config.templates.set('dlc/input-filter@v1.0.0', TPL);
    await h.engine.start({ projectId: PROJECT });

    // 上游全部 done 阶段的产物一股脑附带
    expect(inputTypes(h)).toEqual(['arch-doc', 'code', 'req-doc']);
  });

  it('filter 返回空数组 [] = 不筛选，全量附带（向后兼容）', async () => {
    const h = createHarness({
      resolveTemplate: async () => TPL,
      resolveStageInputFilter: (stageId) => (stageId === 'test' ? [] : undefined),
    });
    h.config.templates.set('dlc/input-filter@v1.0.0', TPL);
    await h.engine.start({ projectId: PROJECT });

    expect(inputTypes(h)).toEqual(['arch-doc', 'code', 'req-doc']);
  });
});
