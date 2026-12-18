/**
 * ADR-014 D3-1 / D3-2：
 * 1. buildPromptPack 映射四段（骨架/团队约定/阶段任务/系统约束）
 * 2. resolvePromptPack：promptRef → team 模板 → promptPack；平台模板/不存在/阶段不符 → 拒绝
 * 3. seedBaselines：每阶段平台基线幂等补齐，不覆盖已有行
 */
import { describe, expect, it } from 'vitest';
import {
  buildPromptPack,
  InMemoryPromptLibrary,
  PLATFORM_PROMPT_BASELINES,
  resolvePromptPack,
  seedBaselines,
  SYSTEM_PROMPT_CONSTRAINTS,
  type PromptTemplate,
} from './index.js';

const teamTpl: PromptTemplate = {
  id: 'team-develop',
  name: '团队开发提示词',
  stageId: 'develop',
  version: 'v1.0.0',
  content: '按 TDD 实现，先写失败用例。',
  conventions: '  PR 必须带变更说明；提交信息用中文。  ',
  scope: 'team',
};

describe('buildPromptPack', () => {
  it('四段映射：骨架/系统约束来自平台，conventions → teamConventions，content → stageTask', () => {
    const pack = buildPromptPack(teamTpl);
    expect(pack.systemSkeleton).toContain('develop');
    expect(pack.systemConstraints).toBe(SYSTEM_PROMPT_CONSTRAINTS);
    expect(pack.teamConventions).toBe('PR 必须带变更说明；提交信息用中文。');
    expect(pack.stageTask).toBe('按 TDD 实现，先写失败用例。');
  });

  it('conventions 为空/缺省 → 不带 teamConventions 段', () => {
    expect(buildPromptPack({ ...teamTpl, conventions: undefined }).teamConventions).toBeUndefined();
    expect(buildPromptPack({ ...teamTpl, conventions: '   ' }).teamConventions).toBeUndefined();
  });
});

describe('resolvePromptPack', () => {
  it('team 模板解析成功', async () => {
    const lib = new InMemoryPromptLibrary();
    await lib.save(teamTpl);
    const pack = await resolvePromptPack(lib, 'team-develop', 'develop');
    expect(pack.stageTask).toBe(teamTpl.content);
    expect(pack.teamConventions).toBe('PR 必须带变更说明；提交信息用中文。');
  });

  it('直接引用平台模板 → 拒绝（提示先 fork）', async () => {
    const lib = new InMemoryPromptLibrary();
    await seedBaselines(lib);
    await expect(resolvePromptPack(lib, 'baseline:develop:standard', 'develop')).rejects.toThrow('请先 fork');
  });

  it('模板不存在 / 阶段不符 → 拒绝', async () => {
    const lib = new InMemoryPromptLibrary();
    await lib.save(teamTpl);
    await expect(resolvePromptPack(lib, 'missing', 'develop')).rejects.toThrow('不存在');
    await expect(resolvePromptPack(lib, 'team-develop', 'test')).rejects.toThrow('属于阶段');
  });
});

describe('seedBaselines（平台基线库）', () => {
  it('每阶段至少 2 条平台基线（scope=platform）', () => {
    const stages = new Set(PLATFORM_PROMPT_BASELINES.map((t) => t.stageId));
    for (const s of ['prepare', 'requirement', 'architecture', 'test-strategy', 'test-case', 'develop', 'code-review', 'test', 'document']) {
      expect(stages.has(s)).toBe(true);
      expect(PLATFORM_PROMPT_BASELINES.filter((t) => t.stageId === s).length).toBeGreaterThanOrEqual(2);
    }
    expect(PLATFORM_PROMPT_BASELINES.every((t) => t.scope === 'platform')).toBe(true);
  });

  it('幂等补齐：第二次调用不重复写、不覆盖已修改的行', async () => {
    const lib = new InMemoryPromptLibrary();
    const added = await seedBaselines(lib);
    expect(added).toHaveLength(PLATFORM_PROMPT_BASELINES.length);
    expect(await seedBaselines(lib)).toEqual([]);

    const edited = { ...PLATFORM_PROMPT_BASELINES[0]!, content: '人工修订' };
    await lib.save(edited);
    await seedBaselines(lib);
    expect((await lib.get(edited.id))?.content).toBe('人工修订');
  });

  it('基线可以先 fork 成 team 模板，再被 resolvePromptPack 接受', async () => {
    const lib = new InMemoryPromptLibrary();
    await seedBaselines(lib);
    const forked = await lib.fork('baseline:develop:standard', { id: 'team-dev' });
    expect(forked.forkedFrom?.id).toBe('baseline:develop:standard');
    const pack = await resolvePromptPack(lib, 'team-dev', 'develop');
    expect(pack.stageTask.length).toBeGreaterThan(0);
  });
});
