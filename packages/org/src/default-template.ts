/**
 * @dlc/org — 内置默认流程模板（8 阶段，与 @dlc/orc-flow DEFAULT_TEMPLATE 对齐）。
 *
 * 语义：模板只描述「阶段列表 + 每阶段审批/复审开关」，不含具体人；
 * 建需求时选模板带出阶段，再为每阶段选负责人/审批人。
 * 审批开关默认全关（不预设），由建需求时按团队实际情况设置。
 */
import type { RequirementTemplate } from './types.js';

export const DEFAULT_REQUIREMENT_TEMPLATE: RequirementTemplate = {
  id: 'dlc/default-requirement-flow',
  code: 'default-flow',
  name: '默认流程（准备→需求→架构→开发→测试→文档）',
  version: 'v1.0.0',
  stages: [
    { stageId: 'prepare', approvalRequired: false, reviewRequired: false },
    { stageId: 'requirement', approvalRequired: false, reviewRequired: false },
    { stageId: 'architecture', approvalRequired: false, reviewRequired: false },
    { stageId: 'develop', approvalRequired: false, reviewRequired: true },
    { stageId: 'test', approvalRequired: false, reviewRequired: true },
    { stageId: 'document', approvalRequired: false, reviewRequired: false },
    { stageId: 'test-strategy', approvalRequired: false, reviewRequired: false },
    { stageId: 'test-case', approvalRequired: false, reviewRequired: false },
  ],
  enabled: true,
};
