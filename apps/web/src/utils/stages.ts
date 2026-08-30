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
