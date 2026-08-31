/**
 * 流程阶段元数据（MVP 内置默认模板 8 阶段；与 @dlc/orc-flow DEFAULT_TEMPLATE 对齐）。
 * 后续"模板可定制"时改为从后端模板接口动态获取。
 */
export const STAGE_IDS = [
  'prepare',
  'req',
  'arch',
  'dev',
  'test',
  'doc',
  'test-prep',
  'test-case',
] as const;

export type StageId = (typeof STAGE_IDS)[number];

export const STAGE_LABELS: Record<StageId, string> = {
  prepare: '准备',
  req: '需求',
  arch: '架构/设计',
  dev: '开发',
  test: '测试',
  doc: '文档',
  'test-prep': '测试准备',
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
  'req',
  'arch',
  'test-prep',
  'test-case',
  'dev',
  'test',
  'doc',
  'cicd',
] as const;

export const FLOW_LIBRARY_LABELS: Record<string, string> = {
  ...STAGE_LABELS,
  cicd: 'CI/CD',
};
