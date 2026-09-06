/**
 * Agent Profile 解析单测：单值、无歧义选择链。
 */
import { describe, expect, it } from 'vitest';
import { resolveAgentProfile } from '../src/agent-profile.js';

const catalog = {
  'openhands-deepseek-v4-pro': { agentId: 'openhands', modelId: 'openai/deepseek-v4-pro#oai' },
  'claude-code-opus': { agentId: 'claude-code', modelId: 'opus' },
};

describe('resolveAgentProfile', () => {
  it('单值链：人工 > 需求 > 团队 > 全局，命中即止（无多命中）', () => {
    expect(
      resolveAgentProfile({ globalDefaultProfileId: 'openhands-deepseek-v4-pro' }, catalog),
    ).toEqual({
      profileId: 'openhands-deepseek-v4-pro',
      agentId: 'openhands',
      modelId: 'openai/deepseek-v4-pro#oai',
    });
    expect(
      resolveAgentProfile(
        { teamDefaultProfileId: 'claude-code-opus', globalDefaultProfileId: 'openhands-deepseek-v4-pro' },
        catalog,
      )?.profileId,
    ).toBe('claude-code-opus');
    expect(
      resolveAgentProfile(
        { requirementProfileId: 'claude-code-opus', teamDefaultProfileId: 'openhands-deepseek-v4-pro' },
        catalog,
      )?.profileId,
    ).toBe('claude-code-opus');
    expect(
      resolveAgentProfile(
        { manualProfileId: 'openhands-deepseek-v4-pro', requirementProfileId: 'claude-code-opus' },
        catalog,
      )?.profileId,
    ).toBe('openhands-deepseek-v4-pro');
  });

  it('无链 / 链给空 → null（回落 env 默认）', () => {
    expect(resolveAgentProfile(null, catalog)).toBeNull();
    expect(resolveAgentProfile(undefined, catalog)).toBeNull();
    expect(resolveAgentProfile({}, catalog)).toBeNull();
  });

  it('catalog 缺 profileId 或字段不全 → null（不静默用错配置）', () => {
    expect(resolveAgentProfile({ globalDefaultProfileId: 'missing' }, catalog)).toBeNull();
    expect(resolveAgentProfile({ globalDefaultProfileId: 'openhands-deepseek-v4-pro' }, {})).toBeNull();
  });
});
