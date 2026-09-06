/**
 * 默认流程模板（内置，S0-3 阶段占位到 P1 可跑的最小闭环）。
 *
 * 7 阶段 SDLC（含小循环）: prepare → requirement → architecture → develop → code-review → test → document
 * 对应设计文档 §5.2 示例拓扑（含并行轨 + 汇合点 + 可选阶段 + 小循环）：
 *   prepare → requirement → architecture → develop → code-review → test → document
 *                          ↳ test-strategy（可选，与 develop 平行）→ test-case（汇合：code-review × test-case）
 *
 * 小循环三阶段（缺口⑦）：develop（AI 开发）→ code-review（独立代码评审，第二双眼睛）→ test（自动测试）。
 *   - code-review 产出 CodeReviewResult（verdict=reject → 打回 develop）；test 产出 TestResultReport（failed>0 → 打回 develop）；
 *   - 两者均配置 rejectToStepKey='develop'（StageNode 顶层字段），走现有
 *     「needs-review/blocked → 人工 submitDecision reject → rollbackTo(develop)」路径；
 *   - TODO(缺口⑦ 第 2 步)：自动回流 —— verdict=reject / failed>0 免人工 submitDecision 直接打回 develop。
 *
 * 注：CI 非独立阶段 —— 通过 ArchitectureSchema 的 buildCommand/testCommand 融入 develop/test。
 *
 * 仅在注入的 resolveTemplate 未提供时作为兜底；集成阶段由 orc-config 按项目返回真实模板。
 */
import type { FlowTemplate } from '@dlc/contracts';

export const DEFAULT_TEMPLATE: FlowTemplate = {
  id: 'dlc/default-flow',
  version: 'v1.0.0',
  name: 'DLC 默认流程（7 阶段：准备→需求→架构→开发→评审→测试→文档，含测试策略/用例扩展，小循环 开发→评审→测试）',
  scope: 'global',
  status: 'active',
  nodes: [
    { stageId: 'prepare', libraryRef: 'prepare', dependsOn: [], optional: false, mode: 'manual' },
    { stageId: 'requirement', libraryRef: 'requirement', dependsOn: [{ nodeId: 'prepare', waitFor: 'all' }], optional: false, mode: 'manual', docTypes: [
      { key: 'schema-doc', name: 'schema 文档', required: true, audience: 'ai' },
      { key: 'spec-doc', name: '内容 Spec 文档', required: true, audience: 'human' },
    ] },
    { stageId: 'architecture', libraryRef: 'architecture', dependsOn: [{ nodeId: 'requirement', waitFor: 'all' }], optional: false, mode: 'manual', docTypes: [
      { key: 'design-doc', name: '架构设计文档', required: true, audience: 'both' },
    ] },
    {
      stageId: 'test-strategy',
      libraryRef: 'test-strategy',
      dependsOn: [{ nodeId: 'requirement', waitFor: 'any' }],
      optional: true,
      mode: 'ai',
    },
    {
      stageId: 'test-case',
      libraryRef: 'test-case',
      dependsOn: [
        { nodeId: 'requirement', waitFor: 'all' },
        { nodeId: 'architecture', waitFor: 'all' },
        { nodeId: 'test-strategy', waitFor: 'any', optional: true },
      ],
      optional: false,
      mode: 'ai',
      // ADR-002：测试用例走流程内 test-case-review human-gate（阻断式）；测试代码评审在 GitLab MR 带外，二者不冲突。
      config: { humanGate: { enabled: true, blocking: true, nodes: ['test-case-review'] } },
    },
    { stageId: 'develop', libraryRef: 'develop', dependsOn: [{ nodeId: 'architecture', waitFor: 'all' }], optional: false, mode: 'ai' },
    // 小循环（缺口⑦）code-review：develop 之后的独立代码评审（第二双眼睛），产出 CodeReviewResult；
    // 评审不过（verdict=reject）→ rejectToStepKey='develop' 打回开发。
    // 注：'code-review' 已正式纳入 @dlc/contracts StageNode.libraryRef 联合（契约解冻），无需类型断言桥接。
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
      dependsOn: [
        // 小循环（缺口⑦）：test 依赖 code-review（评审通过才测试），而非直接依赖 develop
        { nodeId: 'code-review', waitFor: 'all' },
        { nodeId: 'test-case', waitFor: 'all' },
      ],
      optional: false,
      mode: 'ai',
      // 测试不过（TestResultReport.failed>0）→ 打回 develop（跳过中间阶段，整段 [develop..test] 重跑）
      rejectToStepKey: 'develop',
    },
    { stageId: 'document', libraryRef: 'document', dependsOn: [{ nodeId: 'test', waitFor: 'all' }], optional: false, mode: 'ai' },
  ],
};
