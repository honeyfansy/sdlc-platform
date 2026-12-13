/**
 * prompt-library fork 语义（ADR-014 D2）验收测试：
 * 1. fork 复制内容并标 forkedFrom（平台改基线不静默改变团队行为）
 * 2. fork 目标 id 冲突 / 自我复制 → 拒绝（fork 不覆盖）
 * 3. assertTeamUsable：团队不得直接引用 platform 模板；历史数据（无 scope）视为 team
 */

import { describe, expect, it } from 'vitest';
import { assertTeamUsable, InMemoryPromptLibrary, type PromptTemplate } from './index.js';

const platformTemplate: PromptTemplate = {
  id: 'tpl-platform-develop-v1',
  name: '平台基线·开发阶段',
  stageId: 'develop',
  version: 'v1.2.0',
  content: '平台骨架提示词',
  scope: 'platform',
  tags: ['baseline'],
};

async function seeded(): Promise<InMemoryPromptLibrary> {
  const lib = new InMemoryPromptLibrary();
  await lib.save(platformTemplate);
  return lib;
}

describe('InMemoryPromptLibrary.fork', () => {
  it('从平台基线 fork 成 team 版本，记录来源且版本重新起算', async () => {
    const lib = await seeded();
    const forked = await lib.fork(platformTemplate.id, { id: 'tpl-team-develop' });

    expect(forked.scope).toBe('team');
    expect(forked.version).toBe('v1.0.0');
    expect(forked.content).toBe(platformTemplate.content);
    expect(forked.stageId).toBe('develop');
    expect(forked.forkedFrom).toEqual({ id: platformTemplate.id, version: 'v1.2.0' });
    expect(forked.name).toBe('平台基线·开发阶段（团队）');
    // 基线本身未被改动
    expect((await lib.get(platformTemplate.id))?.scope).toBe('platform');
  });

  it('目标 id 已存在 → 拒绝（fork 不覆盖已有模板）', async () => {
    const lib = await seeded();
    await lib.fork(platformTemplate.id, { id: 'tpl-team-develop' });
    await expect(lib.fork(platformTemplate.id, { id: 'tpl-team-develop' })).rejects.toThrow('已存在');
  });

  it('目标 id 与来源相同 → 拒绝自我复制', async () => {
    const lib = await seeded();
    await expect(lib.fork(platformTemplate.id, { id: platformTemplate.id })).rejects.toThrow('不能与来源相同');
  });

  it('来源不存在 → 报错', async () => {
    const lib = await seeded();
    await expect(lib.fork('nope', { id: 'x' })).rejects.toThrow('来源模板不存在');
  });
});

describe('assertTeamUsable', () => {
  it('平台模板被团队直接引用 → 报错并提示先 fork', () => {
    expect(() => assertTeamUsable(platformTemplate, platformTemplate.id)).toThrow('请先 fork');
  });

  it('team 模板与历史数据（无 scope）均可直接使用', async () => {
    const lib = await seeded();
    const forked = await lib.fork(platformTemplate.id, { id: 'tpl-team-develop' });
    expect(assertTeamUsable(forked, forked.id).id).toBe('tpl-team-develop');

    const legacy: PromptTemplate = { ...platformTemplate, id: 'legacy', scope: undefined };
    expect(assertTeamUsable(legacy, 'legacy').id).toBe('legacy');
  });

  it('模板不存在 → 报错', () => {
    expect(() => assertTeamUsable(undefined, 'missing')).toThrow('不存在');
  });
});