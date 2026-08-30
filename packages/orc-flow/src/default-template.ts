/**
 * 默认流程模板（内置，S0-3 阶段占位到 P1 可跑的最小闭环）。
 *
 * 7 阶段 SDLC: prepare → req → arch → dev → test → doc → cicd（cicd 可选扩展点）
 * 对应设计文档 §5.2 示例拓扑（含并行轨 + 汇合点 + 可选阶段）：
 *   prepare → req → arch → dev → test → doc → cicd
 *                          ↳ test-prep（可选，与 dev 平行）→ test-case（汇合：dev × test-case）
 *
 * G-23 CI/CD 扩展点：cicd（libraryRef='cicd'，阶段库已预置）挂在 doc 之后
 * （dependsOn doc，waitFor:'all'），optional:true、mode:'ai' —— 默认不强制，
 * 由团队模板按需启用；未启用时下游不受影响（可选阶段语义）。
 *
 * 仅在注入的 resolveTemplate 未提供时作为兜底；集成阶段由 orc-config 按项目返回真实模板。
 */
import type { FlowTemplate } from '@dlc/contracts';

export const DEFAULT_TEMPLATE: FlowTemplate = {
  id: 'dlc/default-flow',
  version: 'v1.0.0',
  name: 'DLC 默认流程（7 阶段：准备→需求→架构→开发→测试→文档→CI/CD，含测试准备/用例扩展，CI/CD 可选）',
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
    // G-23 CI/CD 扩展点：挂在 doc 之后，可选（团队模板按需启用；默认不强制）
    { stageId: 'cicd', libraryRef: 'cicd', dependsOn: [{ nodeId: 'doc', waitFor: 'all' }], optional: true, mode: 'ai' },
  ],
};
