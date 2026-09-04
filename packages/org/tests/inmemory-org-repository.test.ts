import { describe, expect, it } from 'vitest';
import { createInMemoryOrgRepository } from '../src/inmemory-org-repository.js';
import type { Requirement, StageAssignment, Team, TeamMember, User } from '../src/types.js';

function makeUser(id: string, name: string, unionId?: string): User {
  return { id, name, authSource: unionId ? 'dingtalk' : 'local', status: 'active', ...(unionId ? { dingtalkUnionId: unionId } : {}) };
}

describe('InMemoryOrgRepository', () => {
  it('用户：本地账号可空 unionId、钉钉账号按 unionId 查', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.users.save(makeUser('u1', '本地账号'));
    await repo.users.save(makeUser('u2', '钉钉用户', 'union-2'));

    expect((await repo.users.get('u1'))?.dingtalkUnionId).toBeUndefined();
    expect((await repo.users.getByUnionId('union-2'))?.name).toBe('钉钉用户');
    expect((await repo.users.list())).toHaveLength(2);
  });

  it('用户名局部唯一：自建与钉钉同名可并存，getByUsername 按 authSource 过滤', async () => {
    const repo = createInMemoryOrgRepository();
    // 自建 fansy.li（local）与钉钉 fansy.li（dingtalk，email 前缀派生）同名并存
    await repo.users.save({ ...makeUser('u1', '本地 Fansy'), username: 'fansy.li' });
    await repo.users.save({
      ...makeUser('u2', '钉钉 Fansy', 'union-1'),
      username: 'fansy.li',
    });
    // 仅本地存在的用户名（钉钉无同名）
    await repo.users.save({ ...makeUser('u3', '本地 Peter'), username: 'peter' });

    // 不传 authSource：跨来源返回第一个命中（兼容原语义）
    expect((await repo.users.getByUsername('fansy.li'))?.authSource).toBe('local');
    // 只查本地：命中本地账号，不误匹配钉钉同名用户
    expect((await repo.users.getByUsername('fansy.li', { authSource: 'local' }))?.id).toBe('u1');
    // 只查钉钉：定位到第三方同名账号
    expect((await repo.users.getByUsername('fansy.li', { authSource: 'dingtalk' }))?.id).toBe('u2');
    // 来源不匹配 → 查不到
    expect(await repo.users.getByUsername('peter', { authSource: 'dingtalk' })).toBeUndefined();
    expect(await repo.users.getByUsername('nobody', { authSource: 'local' })).toBeUndefined();
  });

  it('成员借调：一个用户可属多个团队', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.teams.save({ id: 't1', code: 'flight', name: '机票团队' } as Team);
    await repo.teams.save({ id: 't2', code: 'hotel', name: '酒店团队' } as Team);

    // 用户 u1 主属机票团队，借调支持酒店团队
    await repo.members.save({ id: 'm1', teamId: 't1', userId: 'u1', role: 'lead' } as TeamMember);
    await repo.members.save({ id: 'm2', teamId: 't2', userId: 'u1', role: 'member' } as TeamMember);

    expect(await repo.members.listByTeam('t1')).toHaveLength(1);
    expect(await repo.members.listByTeam('t2')).toHaveLength(1);
    expect(await repo.members.listByUser('u1')).toHaveLength(2);
  });

  it('团队层级：listByParent 按父团队过滤（空 → 一级团队）', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.teams.save({ id: 't1', code: 'flight', name: '机票团队' } as Team);
    await repo.teams.save({ id: 't2', code: 'hotel', name: '酒店团队' } as Team);
    await repo.teams.save({ id: 'c1', code: 'flight-inner', name: '机票核心小组', parentId: 't1' } as Team);
    await repo.teams.save({ id: 'c2', code: 'flight-booking', name: '机票预订小组', parentId: 't1' } as Team);

    // 一级团队：parentId 为空（未传 / 传空串结果一致）
    const roots = await repo.teams.listByParent();
    expect(roots.map((t) => t.id).sort()).toEqual(['t1', 't2']);
    expect((await repo.teams.listByParent('')).map((t) => t.id).sort()).toEqual(['t1', 't2']);

    // 二级团队：按父团队过滤
    const children = await repo.teams.listByParent('t1');
    expect(children.map((t) => t.id).sort()).toEqual(['c1', 'c2']);
    expect(await repo.teams.listByParent('t2')).toHaveLength(0);

    // 完整列表含层级字段
    const all = await repo.teams.list();
    expect(all.find((t) => t.id === 'c1')?.parentId).toBe('t1');
  });

  it('需求：projectId 唯一、按团队隔离过滤', async () => {
    const repo = createInMemoryOrgRepository();
    const r1: Requirement = {
      id: 'r1', projectId: 'demo-1', title: '机票需求A', teamId: 't1', ownerId: 'u1',
      lifecycle: 'draft', templateRefId: 'dlc/default-flow', templateRefVersion: 'v1.0.0',
    };
    const r2: Requirement = {
      id: 'r2', projectId: 'demo-2', title: '酒店需求B', teamId: 't2', ownerId: 'u2',
      lifecycle: 'active', currentStage: 'requirement', templateRefId: 'dlc/default-flow', templateRefVersion: 'v1.0.0',
    };
    await repo.requirements.save(r1);
    await repo.requirements.save(r2);

    expect((await repo.requirements.getByProjectId('demo-2'))?.title).toBe('酒店需求B');
    expect(await repo.requirements.list({ teamId: 't1' })).toHaveLength(1);
    expect(await repo.requirements.list({ lifecycle: 'active' })).toHaveLength(1);
  });

  it('阶段分配：多人负责人/审批人，approverIds 空 = 不审批', async () => {
    const repo = createInMemoryOrgRepository();
    const a: StageAssignment = {
      id: 'a1', requirementId: 'r1', stageId: 'develop',
      ownerIds: ['u1', 'u2'], approverIds: [], reviewRequired: true,
    };
    await repo.stageAssignments.save(a);

    const [got] = await repo.stageAssignments.listByRequirement('r1');
    expect(got.ownerIds).toEqual(['u1', 'u2']);
    expect(got.approverIds).toEqual([]);
    expect(got.reviewRequired).toBe(true);
  });
});
