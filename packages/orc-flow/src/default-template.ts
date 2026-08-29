/**
 * 默认流程模板（内置，S0-3 阶段占位到 P1 可跑的最小闭环）。
 *
 * 对应设计文档 §5.2 示例拓扑（含并行轨 + 汇合点 + 可选阶段）：
 *   prepare → req → arch → dev → test → doc
 *                          ↳ test-prep（可选，与 dev 平行）→ test-case（汇合：dev × test-case）
 *
 * 仅在注入的 resolveTemplate 未提供时作为兜底；集成阶段由 orc-config 按项目返回真实模板。
 */
import type { FlowTemplate } from '@dlc/contracts';

export const DEFAULT_TEMPLATE: FlowTemplate = {
  id: 'dlc/default-flow',
  version: 'v1.0.0',
  name: 'DLC 默认流程（准备→需求→架构→开发→测试→文档，含测试准备/用例扩展）',
  scope: 'global',
  status: 'active',
  nodes: [
    { stageId: 'prepare', libraryRef: 'prepare', dependsOn: [], optional: false, mode: 'manual' },
    { stageId: 'req', libraryRef: 'req', dependsOn: [{ nodeId: 'prepare', waitFor: 'all' }], optional: false, mode: 'manual' },
    { stageId: 'arch', libraryRef: 'arch', dependsOn: [{ nodeId: 'req', waitFor: 'all' }], optional: false, mode: 'manual' },
    {
      stageId: 'test-prep',
      libraryRef: 'test-prep',
      dependsOn: [{ nodeId: 'req', waitFor: 'any' }],
      optional: true,
      mode: 'ai',
    },
    {
      stageId: 'test-case',
      libraryRef: 'test-case',
      dependsOn: [
        { nodeId: 'req', waitFor: 'all' },
        { nodeId: 'arch', waitFor: 'all' },
        { nodeId: 'test-prep', waitFor: 'any', optional: true },
      ],
      optional: false,
      mode: 'ai',
    },
    { stageId: 'dev', libraryRef: 'dev', dependsOn: [{ nodeId: 'arch', waitFor: 'all' }], optional: false, mode: 'ai' },
    {
      stageId: 'test',
      libraryRef: 'test',
      dependsOn: [
        { nodeId: 'dev', waitFor: 'all' },
        { nodeId: 'test-case', waitFor: 'all' },
      ],
      optional: false,
      mode: 'ai',
    },
    { stageId: 'doc', libraryRef: 'doc', dependsOn: [{ nodeId: 'test', waitFor: 'all' }], optional: false, mode: 'ai' },
  ],
};
