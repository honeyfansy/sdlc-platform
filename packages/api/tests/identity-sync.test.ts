import { describe, expect, it } from 'vitest';
import { syncIdentitySnapshot } from '../src/identity-sync.js';
import { createInMemoryOrgRepository } from '@dlc/org';
import type { IdentitySyncInput } from '../src/identity-sync.js';

async function setup() {
  const org = createInMemoryOrgRepository();
  await org.users.save({ id: 'U1', name: '张三', authSource: 'dingtalk', status: 'active' });
  await org.users.save({ id: 'U2', name: '李四', authSource: 'dingtalk', status: 'active' });
  await org.users.save({ id: 'U3', name: '王五', authSource: 'dingtalk', status: 'active' });
  return org;
}

const baseInput: IdentitySyncInput = {
  provider: 'dingtalk',
  nodes: [
    { sourceRef: '101', name: '机票事业部', memberRefs: ['u1', 'u2'] },
    { sourceRef: '102', name: '酒店事业部', memberRefs: ['u3'] },
  ],
  users: [
    { externalId: 'u1', userId: 'U1' },
    { externalId: 'u2', userId: 'U2' },
    { externalId: 'u3', userId: 'U3' },
  ],
};

describe('syncIdentitySnapshot 外部身份投影', () => {
  it('首次同步：space + identity_link + hr_sync membership 落库', async () => {
    const org = await setup();
    const stats = await syncIdentitySnapshot(org, baseInput);
    expect(stats.createdSpaces).toBe(2);
    expect(stats.linkedIdentities).toBe(3);
    expect(stats.addedMembers).toBe(3);

    expect((await org.spaces.getBySourceRef('101'))?.name).toBe('机票事业部');
    expect((await org.identityLinks.getByExternal('dingtalk', 'u1'))?.userId).toBe('U1');
    const space = await org.spaces.getBySourceRef('101');
    expect(await org.memberships.listBySpace(space!.id, 'hr_sync')).toHaveLength(2);
  });

  it('二次同步完全幂等', async () => {
    const org = await setup();
    await syncIdentitySnapshot(org, baseInput);
    const stats = await syncIdentitySnapshot(org, baseInput);
    expect(stats.createdSpaces).toBe(0);
    expect(stats.linkedIdentities).toBe(0);
    expect(stats.addedMembers).toBe(0);
    expect(stats.removedMembers).toBe(0);
  });

  it('换名：stable id 不变 → 自动改名', async () => {
    const org = await setup();
    await syncIdentitySnapshot(org, baseInput);
    const stats = await syncIdentitySnapshot(org, {
      ...baseInput,
      nodes: [{ ...baseInput.nodes[0], name: '机票与航旅事业部' }, baseInput.nodes[1]],
    });
    expect(stats.renamedSpaces).toBe(1);
    expect((await org.spaces.getBySourceRef('101'))?.name).toBe('机票与航旅事业部');
  });

  it('调动：A 减员 + B 增员', async () => {
    const org = await setup();
    await syncIdentitySnapshot(org, baseInput);
    const stats = await syncIdentitySnapshot(org, {
      ...baseInput,
      nodes: [
        { ...baseInput.nodes[0], memberRefs: ['u1'] },
        { ...baseInput.nodes[1], memberRefs: ['u3', 'u2'] },
      ],
    });
    expect(stats.removedMembers).toBe(1);
    expect(stats.addedMembers).toBe(1);
    const s1 = (await org.spaces.getBySourceRef('101'))!;
    const s2 = (await org.spaces.getBySourceRef('102'))!;
    expect(await org.memberships.find('U2', s1.id, 'hr_sync')).toBeUndefined();
    expect(await org.memberships.find('U2', s2.id, 'hr_sync')).toBeDefined();
  });

  it('部门全部消失：生成变更单，不自动删数据', async () => {
    const org = await setup();
    await syncIdentitySnapshot(org, baseInput);
    const stats = await syncIdentitySnapshot(org, {
      ...baseInput,
      nodes: [{ sourceRef: '999', name: '新事业部', memberRefs: ['u1', 'u2', 'u3'] }],
    });
    expect(stats.changeRequests).toBe(1);
    const pending = await org.changeRequests.list('pending');
    expect(pending).toHaveLength(1);
    expect(pending[0].disappearedSpaceIds).toContain('101');
  });

  it('变更单去重：同来源不重复生成', async () => {
    const org = await setup();
    await syncIdentitySnapshot(org, baseInput);
    const merged: IdentitySyncInput = {
      ...baseInput,
      nodes: [{ sourceRef: '999', name: '新事业部', memberRefs: ['u1', 'u2', 'u3'] }],
    };
    await syncIdentitySnapshot(org, merged);
    const stats = await syncIdentitySnapshot(org, merged);
    expect(stats.changeRequests).toBe(0);
    expect(await org.changeRequests.list('pending')).toHaveLength(1);
  });

  it('新增 identity_link 只建锚点，不覆盖已有绑定', async () => {
    const org = await setup();
    await syncIdentitySnapshot(org, baseInput);
    const stats = await syncIdentitySnapshot(org, {
      ...baseInput,
      users: [...baseInput.users, { externalId: 'u1', userId: 'U2' }],
    });
    expect(stats.linkedIdentities).toBe(0);
    expect((await org.identityLinks.getByExternal('dingtalk', 'u1'))?.userId).toBe('U1');
  });
});
