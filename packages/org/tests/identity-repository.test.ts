import { describe, expect, it } from 'vitest';
import { createInMemoryOrgRepository } from '../src/inmemory-org-repository.js';
import type { ChangeRequest, Membership } from '../src/types.js';

describe('身份与空间域仓储（阶段 1 + 5）', () => {
  it('三个新仓储挂载到 OrgRepository 聚合', async () => {
    const repo = createInMemoryOrgRepository();
    expect(repo.spaces).toBeDefined();
    expect(repo.memberships).toBeDefined();
    expect(repo.identityLinks).toBeDefined();
    expect(repo.changeRequests).toBeDefined();
  });

  it('space：save/get、改名只改本体、sourceRef 锚点、归档只读', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.spaces.save({ id: 'S1', name: '机票事业部', type: 'org', sourceRef: 'dept-001', status: 'active' });
    expect((await repo.spaces.get('S1'))?.name).toBe('机票事业部');

    await repo.spaces.save({ id: 'S1', name: '机票与航旅事业部', type: 'org', sourceRef: 'dept-001', status: 'active' });
    expect((await repo.spaces.get('S1'))?.name).toBe('机票与航旅事业部');
    expect((await repo.spaces.getBySourceRef('dept-001'))?.id).toBe('S1');

    await repo.spaces.archive('S1');
    expect((await repo.spaces.get('S1'))?.status).toBe('archived');
    expect((await repo.spaces.list({ status: 'active' })).every((s) => s.id !== 'S1')).toBe(true);
  });

  it('membership：(user,space,source) 唯一、listByUser、过期失效、来源隔离', async () => {
    const repo = createInMemoryOrgRepository();
    const m: Membership = { id: 'M1', userId: 'U1', spaceId: 'S1', role: 'owner', source: 'appointment' };
    await repo.memberships.save(m);
    await repo.memberships.save({ id: 'M2', userId: 'U1', spaceId: 'S1', role: 'member', source: 'hr_sync' });

    expect((await repo.memberships.find('U1', 'S1', 'appointment'))?.id).toBe('M1');
    expect(await repo.memberships.listByUser('U1')).toHaveLength(2);
    expect(await repo.memberships.listBySpace('S1', 'hr_sync')).toHaveLength(1);

    await repo.memberships.save({
      id: 'M3', userId: 'U3', spaceId: 'S1', role: 'member', source: 'appointment',
      expiresAt: '2020-01-01T00:00:00Z',
    });
    expect(await repo.memberships.listByUser('U3', true)).toHaveLength(0);
    expect(await repo.memberships.listByUser('U3', false)).toHaveLength(1);

    await repo.memberships.removeByKey('U1', 'S1', 'hr_sync');
    expect(await repo.memberships.find('U1', 'S1', 'hr_sync')).toBeUndefined();
    expect((await repo.memberships.find('U1', 'S1', 'appointment'))?.id).toBe('M1');
  });

  it('identity_link：provider+externalId 锚点、一人多身份', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.identityLinks.save({
      id: 'L1', userId: 'U1', provider: 'dingtalk', externalId: 'union-001',
    });
    expect((await repo.identityLinks.getByExternal('dingtalk', 'union-001'))?.userId).toBe('U1');
    await repo.identityLinks.save({ id: 'L2', userId: 'U1', provider: 'oidc', externalId: 'sub-xxx' });
    expect(await repo.identityLinks.listByUser('U1')).toHaveLength(2);
  });

  it('change_request：save/list/confirm/reject', async () => {
    const repo = createInMemoryOrgRepository();
    const cr: ChangeRequest = {
      id: 'CR1', kind: 'merge', provider: 'hr_sync', sourceRef: 'D1',
      disappearedSpaceIds: ['D1', 'D2'],
      affectedData: [{ type: 'requirement', id: 'R1', spaceId: 'D1' }],
      status: 'pending', createdAt: '2026-11-29T00:00:00Z',
    };
    await repo.changeRequests.save(cr);
    expect((await repo.changeRequests.get('CR1'))?.kind).toBe('merge');
    expect(await repo.changeRequests.list('pending')).toHaveLength(1);

    const confirmed = await repo.changeRequests.confirm('CR1', {
      targetSpaceId: 'D3', operatorId: 'U1', decidedAt: '2026-11-29T01:00:00Z',
    });
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.resolution?.targetSpaceId).toBe('D3');
    expect(await repo.changeRequests.list('pending')).toHaveLength(0);

    await repo.changeRequests.reject('CR1');
    expect((await repo.changeRequests.get('CR1'))?.status).toBe('rejected');
  });
});
