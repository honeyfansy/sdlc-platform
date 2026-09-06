import { describe, it, expect } from 'vitest';
import type { GateProfile } from '../src/gate-profile.js';
import {
  buildSeedGateProfiles,
  InMemoryGateProfileBindingRepository,
  InMemoryGateProfileRepository,
  latestProfile,
} from '../src/gate-profile.js';

function profile(id: string, version: string, rule: string): GateProfile {
  return {
    id,
    version,
    name: `${id}@${version}`,
    scope: 'platform',
    gates: { l2: { rules: [rule] } },
  };
}

describe('InMemoryGateProfileRepository', () => {
  it('save/get/list/delete + 版本 新→旧 排序 + latest 解析', async () => {
    const repo = new InMemoryGateProfileRepository();
    await repo.save(profile('req-standard', 'v1.0.0', 'a'));
    await repo.save(profile('req-standard', 'v1.2.0', 'b'));
    await repo.save(profile('req-standard', 'v1.10.0', 'c'));
    await repo.save(profile('arch-standard', 'v1.0.0', 'd'));

    const got = await repo.get('req-standard', 'v1.2.0');
    expect(got?.gates.l2?.rules).toEqual(['b']);

    const list = await repo.list('req-standard');
    expect(list.map((p) => p.version)).toEqual(['v1.10.0', 'v1.2.0', 'v1.0.0']);

    expect((await latestProfile(repo, 'req-standard'))?.version).toBe('v1.10.0');
    expect(await latestProfile(repo, 'no-such')).toBeUndefined();

    await repo.delete('req-standard', 'v1.2.0');
    expect(await repo.get('req-standard', 'v1.2.0')).toBeUndefined();
  });

  it('返回深拷贝（外部改动不影响仓储）', async () => {
    const repo = new InMemoryGateProfileRepository();
    await repo.save(profile('req-standard', 'v1.0.0', 'a'));
    const got = await repo.get('req-standard', 'v1.0.0');
    got!.gates.l2!.rules!.push('mutated');
    expect((await repo.get('req-standard', 'v1.0.0'))?.gates.l2?.rules).toEqual(['a']);
  });
});

describe('InMemoryGateProfileBindingRepository', () => {
  it('save/get/listByTemplate/delete', async () => {
    const repo = new InMemoryGateProfileBindingRepository();
    await repo.save({ templateId: 't1', templateVersion: 'v1', stageId: 'requirement', profileId: 'req-standard' });
    await repo.save({ templateId: 't1', templateVersion: 'v1', stageId: 'architecture', profileId: 'arch-standard', profileVersion: 'v2' });
    await repo.save({ templateId: 't2', templateVersion: 'v1', stageId: 'requirement', profileId: 'other' });

    expect(await repo.get('t1', 'v1', 'requirement')).toEqual({
      templateId: 't1',
      templateVersion: 'v1',
      stageId: 'requirement',
      profileId: 'req-standard',
    });
    expect((await repo.listByTemplate('t1', 'v1')).map((b) => b.stageId).sort()).toEqual([
      'architecture',
      'requirement',
    ]);
    await repo.delete('t1', 'v1', 'requirement');
    expect(await repo.get('t1', 'v1', 'requirement')).toBeUndefined();
  });
});

describe('buildSeedGateProfiles', () => {
  it('提供人机三阶段基础档', () => {
    const seeds = buildSeedGateProfiles();
    expect(seeds.map((p) => p.id).sort()).toEqual(['arch-standard', 'prepare-standard', 'req-standard']);
    for (const p of seeds) {
      expect(p.gates.l2?.rules).toContain('checksum-present');
    }
  });
});
