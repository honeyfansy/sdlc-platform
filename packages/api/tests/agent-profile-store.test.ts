/**
 * InMemoryAgentProfileStore 单测：默认链（需求×阶段 > 团队 > 全局）与目录种子。
 */
import { describe, expect, it } from 'vitest';
import { InMemoryAgentProfileStore } from '../src/agent-profile-store.js';

describe('InMemoryAgentProfileStore', () => {
  it('默认链：需求×阶段 > 团队 > 全局（唯一无歧义，resolveAgentProfile 取首个非空）', () => {
    const s = new InMemoryAgentProfileStore();
    expect(s.getChain('p1', 'develop', 'team-a')).toEqual({
      requirementProfileId: undefined,
      teamDefaultProfileId: undefined,
      globalDefaultProfileId: 'openhands-deepseek-v4-pro',
    });

    s.setTeamDefault('team-a', 'claude-code-opus');
    s.setRequirementStage('p1', 'develop', 'openhands-deepseek-v4-pro');

    expect(s.getChain('p1', 'develop', 'team-a').requirementProfileId).toBe(
      'openhands-deepseek-v4-pro',
    );
    expect(s.getChain('p2', 'develop', 'team-a').teamDefaultProfileId).toBe('claude-code-opus');
    expect(s.getChain('p2', 'test', 'team-b').globalDefaultProfileId).toBe(
      'openhands-deepseek-v4-pro',
    );
  });

  it('catalog 种子含 2 个 profile（agent 固定 openhands，只配模型）', () => {
    const s = new InMemoryAgentProfileStore();
    const keys = Object.keys(s.catalogRecord());
    expect(keys).toHaveLength(2);
    expect(s.catalogRecord()['openhands-deepseek-v4-pro']).toEqual({
      agentId: 'openhands',
      modelId: 'openai/deepseek-v4-pro#oai',
    });
    expect(s.catalogRecord()['openhands-deepseek-v4-flash']).toEqual({
      agentId: 'openhands',
      modelId: 'openai/deepseek-v4-flash#oai',
    });
  });
});
