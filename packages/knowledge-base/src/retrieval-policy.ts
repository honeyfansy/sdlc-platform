/**
 * @dlc/knowledge-base — 阶段检索策略（F-302 / ADR-013 §七 裁决的落地口径）
 *
 * 裁决原文：检索按**阶段分档**，不是一刀切。
 *
 * | 阶段类型 | 阶段 | 检索 |
 * |---|---|---|
 * | 人机阶段（人主导，AI 辅助起草） | prepare / requirement / architecture / test-strategy | 允许，**只读** |
 * | AI 驱动阶段（AI 主导产出，门禁校验） | develop / code-review / test / document | **关闭** |
 *
 * 为什么 AI 驱动阶段要关：检索片段一旦进上下文，LLM 会把它当**工程事实**引用，
 * 门禁（编译、单测、review）查不出来 —— 污染的是产出而不是流程。
 * 人机阶段不同：人本来就在往里贴资料，检索只是省打字。
 *
 * 实现口径：策略在平台侧判定（`AI_DRIVEN_STAGES` 是关闭集），sidecar 只吃一个布尔量，
 * 不允许各执行体自己决定要不要检索。
 */

/** AI 驱动阶段：检索关闭（F-302） */
export const AI_DRIVEN_STAGES: readonly string[] = ['develop', 'code-review', 'test', 'document'];

export type RetrievalMode = 'read-only' | 'closed';

export interface RetrievalPolicyOptions {
  /** 覆盖关闭集（流程模板可加阶段，如某些团队的 `release`） */
  aiDrivenStages?: readonly string[];
  /** 显式放开某阶段（逃生阀，需审计；默认空） */
  allowStages?: readonly string[];
}

/** 阶段 → 检索模式 */
export function retrievalModeOf(stageId: string, options: RetrievalPolicyOptions = {}): RetrievalMode {
  const id = stageId.trim();
  if ((options.allowStages ?? []).some((s) => s.trim() === id)) return 'read-only';
  const closed = options.aiDrivenStages ?? AI_DRIVEN_STAGES;
  return closed.some((s) => s.trim() === id) ? 'closed' : 'read-only';
}

/** 该阶段是否允许检索（sidecar 只吃这个布尔量） */
export function isRetrievalAllowed(stageId: string, options: RetrievalPolicyOptions = {}): boolean {
  return retrievalModeOf(stageId, options) === 'read-only';
}

/** 判定依据（审计用：为什么这个阶段开了/关了） */
export function explainRetrievalPolicy(
  stageId: string,
  options: RetrievalPolicyOptions = {},
): { stageId: string; mode: RetrievalMode; reason: string } {
  const mode = retrievalModeOf(stageId, options);
  const reason =
    mode === 'closed'
      ? 'AI 驱动阶段：上下文封闭，检索片段会被当作工程事实，门禁查不出来（F-302）'
      : '人机阶段：允许只读检索（不写入知识库、不触发写回）';
  return { stageId, mode, reason };
}