/**
 * 流程阶段元数据（MVP 内置默认模板 8 阶段；与 @dlc/orc-flow DEFAULT_TEMPLATE 对齐）。
 * 后续"模板可定制"时改为从后端模板接口动态获取。
 */
export const STAGE_IDS = [
  'prepare',
  'requirement',
  'architecture',
  'develop',
  'test',
  'document',
  'test-strategy',
  'test-case',
] as const;

export type StageId = (typeof STAGE_IDS)[number];

export const STAGE_LABELS: Record<StageId, string> = {
  prepare: '准备',
  requirement: '需求',
  architecture: '架构/设计',
  develop: '开发',
  test: '测试',
  document: '文档',
  'test-strategy': '测试策略',
  'test-case': '测试用例',
};

export function stageLabel(stageId: string): string {
  return STAGE_LABELS[stageId as StageId] ?? stageId;
}

/**
 * flow 模板（FlowTemplate）可引用的阶段库（F-1000a 预置 9 阶段，
 * 对齐 @dlc/contracts StageNode.libraryRef 冻结联合）。
 */
export const FLOW_LIBRARY_IDS = [
  'prepare',
  'requirement',
  'architecture',
  'test-strategy',
  'test-case',
  'develop',
  'test',
  'document',
  'cicd',
] as const;

export const FLOW_LIBRARY_LABELS: Record<string, string> = {
  ...STAGE_LABELS,
  cicd: 'CI/CD',
};
