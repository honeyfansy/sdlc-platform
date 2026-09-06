/**
 * Agent Profile 数据源（段 A，内存 MVP）：profile 目录 + 默认链（需求×阶段 / 团队 / 全局）。
 *
 * - profile 目录 = profileId → {agentId, modelId}（agent+model 原子绑定，动态配置，新增=加一行，不发版）；
 * - 默认链求值由 orc-flow 的 resolveAgentProfile 完成（单值、无歧义），本 store 只提供
 *   chain 输入：requirementProfileId / teamDefaultProfileId / globalDefaultProfileId；
 * - MVP 内存实现，后续接 Postgres（表 + 迁移）与页面 CRUD。
 */
import type { AgentProfileChain, AgentProfileDefinition } from '@dlc/orc-flow';

/** 种子目录（agent 固定 openhands，只配模型）。 */
export const DEFAULT_AGENT_PROFILE_CATALOG: Record<string, AgentProfileDefinition> = {
  'openhands-deepseek-v4-flash': { agentId: 'openhands', modelId: 'openai/deepseek-v4-flash#oai' },
  'openhands-deepseek-v4-pro': { agentId: 'openhands', modelId: 'openai/deepseek-v4-pro#oai' },
};

export class InMemoryAgentProfileStore {
  private readonly catalog: Record<string, AgentProfileDefinition>;
  /** 需求 × 阶段 显式 profile：`${projectId}:${stageId}` → profileId */
  private readonly requirementStage = new Map<string, string>();
  /** 团队默认 profile：teamId → profileId */
  private readonly teamDefault = new Map<string, string>();
  /** 全局默认 profileId（页面可见，始终有值）。 */
  globalDefaultProfileId = 'openhands-deepseek-v4-pro';

  constructor(catalog: Record<string, AgentProfileDefinition> = DEFAULT_AGENT_PROFILE_CATALOG) {
    this.catalog = { ...catalog };
  }

  catalogRecord(): Record<string, AgentProfileDefinition> {
    return { ...this.catalog };
  }

  listProfiles(): { profileId: string; agentId: string; modelId: string }[] {
    return Object.entries(this.catalog).map(([profileId, def]) => ({
      profileId,
      agentId: def.agentId,
      modelId: def.modelId,
    }));
  }

  upsertProfile(profileId: string, agentId: string, modelId: string): void {
    this.catalog[profileId] = { agentId, modelId };
  }

  teamDefaultsRecord(): Record<string, string> {
    return Object.fromEntries(this.teamDefault);
  }

  requirementStageRecord(): Record<string, string> {
    return Object.fromEntries(this.requirementStage);
  }

  setRequirementStage(projectId: string, stageId: string, profileId: string): void {
    this.requirementStage.set(`${projectId}:${stageId}`, profileId);
  }

  setTeamDefault(teamId: string, profileId: string): void {
    this.teamDefault.set(teamId, profileId);
  }

  setGlobalDefault(profileId: string): void {
    this.globalDefaultProfileId = profileId;
  }

  getChain(projectId: string, stageId: string, teamId: string | undefined): AgentProfileChain {
    return {
      requirementProfileId: this.requirementStage.get(`${projectId}:${stageId}`),
      teamDefaultProfileId: teamId !== undefined ? this.teamDefault.get(teamId) : undefined,
      globalDefaultProfileId: this.globalDefaultProfileId,
    };
  }
}
