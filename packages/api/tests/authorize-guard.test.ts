import { describe, expect, it } from 'vitest';
import { guard, resolveGuardMode, bootstrapPolicies } from '../src/authorize-guard.js';
import { createInMemoryOrgRepository } from '@dlc/org';
import type { User } from '@dlc/org';
import type { DecisionDiff } from '../src/authorize-guard.js';

async function setup() {
  const org = createInMemoryOrgRepository();
  await org.users.save({ id: 'ADMIN', name: '管理员', authSource: 'local', status: 'active', isGlobalAdmin: true });
  await org.users.save({ id: 'LEAD', name: '负责人', authSource: 'local', status: 'active' });
  await org.users.save({ id: 'MEMBER', name: '成员', authSource: 'local', status: 'active' });
  await org.teams.save({ id: 'T1', code: 'flight', name: '机票', status: 'active' });
  await org.members.save({ id: 'M1', userId: 'LEAD', teamId: 'T1', role: 'lead' });
  await org.members.save({ id: 'M2', userId: 'MEMBER', teamId: 'T1', role: 'member' });
  return org;
}

const policies = bootstrapPolicies();
const ctx = async (org: Awaited<ReturnType<typeof setup>>, id: string, mode: 'shadow' | 'enforce', diffs?: DecisionDiff[]) => ({
  org,
  currentUser: (await org.users.get(id)) as User,
  policies,
  mode,
  ...(diffs === undefined ? {} : { onDecisionDiff: (d: DecisionDiff) => diffs.push(d) }),
});
const maintainReq = {
  action: 'team:maintain-members',
  resource: { type: 'team', id: 'T1', attributes: { teamId: 'T1' } },
  legacyAllowed: false,
};

describe('resolveGuardMode', () => {
  it('默认 shadow，enforce 大小写不敏感，非法值回退 shadow', () => {
    expect(resolveGuardMode('enforce')).toBe('enforce');
    expect(resolveGuardMode('ENFORCE')).toBe('enforce');
    expect(resolveGuardMode('shadow')).toBe('shadow');
    expect(resolveGuardMode(undefined)).toBe('shadow');
    expect(resolveGuardMode('bogus')).toBe('shadow');
  });
});

describe('guard 模式切换', () => {
  it('shadow：新引擎 allow 但返回旧判定，差异记录 applied=shadow', async () => {
    const org = await setup();
    const diffs: DecisionDiff[] = [];
    const r = await guard(await ctx(org, 'LEAD', 'shadow', diffs), maintainReq);
    expect(r).toBe(false);
    expect(diffs).toHaveLength(1);
    expect(diffs[0].authorizeAllowed).toBe(true);
    expect(diffs[0].applied).toBe('shadow');
  });

  it('enforce：返回新判定，差异仍记录 applied=enforce', async () => {
    const org = await setup();
    const diffs: DecisionDiff[] = [];
    const r = await guard(await ctx(org, 'LEAD', 'enforce', diffs), maintainReq);
    expect(r).toBe(true);
    expect(diffs[0].applied).toBe('enforce');
  });

  it('全局管理员：通配符策略 allow 全部', async () => {
    const org = await setup();
    expect(await guard(await ctx(org, 'ADMIN', 'enforce'), maintainReq)).toBe(true);
  });

  it('普通成员：默认拒绝（角色标记区分，不会因同 team 误 allow）', async () => {
    const org = await setup();
    expect(await guard(await ctx(org, 'MEMBER', 'enforce'), maintainReq)).toBe(false);
  });

  it('需求负责人：ownerId 业务资格注入后 allow', async () => {
    const org = await setup();
    const req = {
      action: 'requirement:reassign',
      resource: { type: 'requirement', id: 'R1', attributes: { ownerId: 'LEAD' } },
      legacyAllowed: false,
    };
    expect(await guard(await ctx(org, 'LEAD', 'enforce'), req)).toBe(true);
  });

  it('非负责人换人：默认拒绝', async () => {
    const org = await setup();
    const req = {
      action: 'requirement:reassign',
      resource: { type: 'requirement', id: 'R1', attributes: { ownerId: 'ADMIN' } },
      legacyAllowed: false,
    };
    expect(await guard(await ctx(org, 'LEAD', 'enforce'), req)).toBe(false);
  });

  it('新旧判定一致时不产生差异', async () => {
    const org = await setup();
    const diffs: DecisionDiff[] = [];
    await guard(await ctx(org, 'MEMBER', 'enforce', diffs), { ...maintainReq, legacyAllowed: false });
    expect(diffs).toHaveLength(0);
  });
});

describe('bootstrapPolicies', () => {
  it('种子策略含全局管理员、团队负责人、需求负责人，均为 allow', () => {
    const ps = bootstrapPolicies();
    expect(ps.map((p) => p.id)).toEqual([
      'bootstrap-global-admin',
      'bootstrap-team-owner-maintain',
      'bootstrap-requirement-owner-reassign',
    ]);
    expect(ps.every((p) => p.effect === 'allow')).toBe(true);
  });
});
