/**
 * Agent Profile 解析（段 A/TS）：单值、无歧义选择链 → 决议 {profileId, agentId, modelId}。
 *
 * - Agent Profile = agent + model 的原子绑定（profileId 唯一名，如 openhands-deepseek-v4-pro）；
 * - 选择链：人工(本次) > 需求×阶段 > 团队默认 > 全局默认，取**第一个非空**，命中即止（无多命中）；
 * - catalog 把 profileId 展开为 {agentId, modelId}；链给了 profileId 但 catalog 缺/字段不全 → null
 *   （调用方回落 env 默认，不静默用错配置）。
 *
 * 纯函数、零 IO，可单测；扩展新维度 = 在 chain 上加一个可选字段（不改主干）。
 */

export interface AgentProfileDefinition {
  agentId: string;
  modelId: string;
}

export interface AgentProfileResolution {
  profileId: string;
  agentId: string;
  modelId: string;
}

export interface AgentProfileChain {
  /** 本次人工手选（仅本次生效，最高优先级） */
  manualProfileId?: string;
  /** 需求 × 阶段 显式配置 */
  requirementProfileId?: string;
  /** 团队默认 */
  teamDefaultProfileId?: string;
  /** 全局默认 */
  globalDefaultProfileId?: string;
}

export function resolveAgentProfile(
  chain: AgentProfileChain | null | undefined,
  catalog: Record<string, AgentProfileDefinition> | null | undefined,
): AgentProfileResolution | null {
  if (chain === null || chain === undefined) return null;
  const profileId =
    chain.manualProfileId ??
    chain.requirementProfileId ??
    chain.teamDefaultProfileId ??
    chain.globalDefaultProfileId;
  if (profileId === undefined || profileId === '') return null;
  const def = catalog === undefined || catalog === null ? undefined : catalog[profileId];
  if (def === undefined || !def.agentId || !def.modelId) return null;
  return { profileId, agentId: def.agentId, modelId: def.modelId };
}
