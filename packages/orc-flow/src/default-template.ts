/**
 * 默认流程模板（内置，S0-3 阶段占位到 P1 可跑的最小闭环）。
 *
 * 7 阶段 SDLC（含小循环）: prepare → req → arch → dev → cr → test → doc → cicd（cicd 可选扩展点）
 * 对应设计文档 §5.2 示例拓扑（含并行轨 + 汇合点 + 可选阶段 + 小循环）：
 *   prepare → req → arch → dev → cr → test → doc → cicd
 *                          ↳ test-prep（可选，与 dev 平行）→ test-case（汇合：cr × test-case）
 *
 * 小循环三阶段（缺口⑦）：dev（AI 开发）→ cr（独立代码评审，第二双眼睛）→ test（自动测试）。
 *   - cr 产出 CodeReviewResult（verdict=reject → 打回 dev）；test 产出 TestResultReport（failed>0 → 打回 dev）；
 *   - 两者均配置 rejectToStepKey='dev'（StageNode 顶层字段），走现有
 *     「needs-review/blocked → 人工 submitDecision reject → rollbackTo(dev)」路径；
 *   - TODO(缺口⑦ 第 2 步)：自动回流 —— verdict=reject / failed>0 免人工 submitDecision 直接打回 dev。
 *
 * G-23 CI/CD 扩展点：cicd（libraryRef='cicd'，阶段库已预置）挂在 doc 之后
 * （dependsOn doc，waitFor:'all'），optional:true、mode:'ai' —— 默认不强制，
 * 由团队模板按需启用；未启用时下游不受影响（可选阶段语义）。
 *
 * 仅在注入的 resolveTemplate 未提供时作为兜底；集成阶段由 orc-config 按项目返回真实模板。
 */
import type { FlowTemplate, StageNode } from '@dlc/contracts';

export const DEFAULT_TEMPLATE: FlowTemplate = {
  id: 'dlc/default-flow',
  version: 'v1.0.0',
  name: 'DLC 默认流程（7 阶段：准备→需求→架构→开发→评审→测试→文档→CI/CD，含测试准备/用例扩展，小循环 开发→评审→测试，CI/CD 可选）',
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
    // 小循环（缺口⑦）cr：dev 之后的独立代码评审（第二双眼睛），产出 CodeReviewResult；
    // 评审不过（verdict=reject）→ rejectToStepKey='dev' 打回开发。
    // 注：契约冻结期 bridge —— contracts 的 StageNode.libraryRef 联合暂不含 'cr'，
    // 阶段库侧 StageLibraryId 已含 'cr'（orc-config），此处以类型断言桥接；契约解冻后移除。
    {
      stageId: 'cr',
      libraryRef: 'cr' as StageNode['libraryRef'],
      dependsOn: [{ nodeId: 'dev', waitFor: 'all' }],
      optional: false,
      mode: 'ai',
      rejectToStepKey: 'dev',
    },
    {
      stageId: 'test',
      libraryRef: 'test',
      dependsOn: [
        // 小循环（缺口⑦）：test 依赖 cr（评审通过才测试），而非直接依赖 dev
        { nodeId: 'cr', waitFor: 'all' },
        { nodeId: 'test-case', waitFor: 'all' },
      ],
      optional: false,
      mode: 'ai',
      // 测试不过（TestResultReport.failed>0）→ 打回 dev（跳过中间阶段，整段 [dev..test] 重跑）
      rejectToStepKey: 'dev',
    },
    { stageId: 'doc', libraryRef: 'doc', dependsOn: [{ nodeId: 'test', waitFor: 'all' }], optional: false, mode: 'ai' },
    // G-23 CI/CD 扩展点：挂在 doc 之后，可选（团队模板按需启用；默认不强制）
    { stageId: 'cicd', libraryRef: 'cicd', dependsOn: [{ nodeId: 'doc', waitFor: 'all' }], optional: true, mode: 'ai' },
  ],
};
