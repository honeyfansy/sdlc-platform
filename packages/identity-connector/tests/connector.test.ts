import { describe, expect, it } from 'vitest';
import { diffSnapshots, classifyDiff, planSync, mergeIdentityLinks } from '../src/diff.js';
import { applyConfirmedChange, applyConfirmedChanges, isClean } from '../src/executor.js';
import type { OrgSnapshot, OrgNodeSnapshot, ConfirmedChange } from '../src/types.js';

const snap = (nodes: OrgNodeSnapshot[]): OrgSnapshot => ({
  provider: 'dingtalk', capturedAt: '2026-11-29T00:00:00Z', nodes,
});
const node = (ref: string, name: string, members: string[] = []): OrgNodeSnapshot => ({
  sourceRef: ref, name, memberRefs: members,
});

describe('diffSnapshots / planSync 组织变更分类', () => {
  it('换名：stable id 不变 → 自动 rename', () => {
    const plan = planSync(
      snap([node('D1', '机票事业部', ['U1', 'U2'])]),
      snap([node('D1', '机票与航旅事业部', ['U1', 'U2'])]),
    );
    expect(plan.deterministic).toEqual([{ type: 'rename-space', sourceRef: 'D1', name: '机票与航旅事业部' }]);
    expect(plan.changeRequests).toHaveLength(0);
  });

  it('入职：成员增加 → add-member', () => {
    const plan = planSync(snap([node('D1', '机票', ['U1'])]), snap([node('D1', '机票', ['U1', 'U2'])]));
    expect(plan.deterministic).toContainEqual({ type: 'add-member', sourceRef: 'D1', memberRef: 'U2' });
  });

  it('离职：成员减少 → remove-member', () => {
    const plan = planSync(snap([node('D1', '机票', ['U1', 'U2'])]), snap([node('D1', '机票', ['U1'])]));
    expect(plan.deterministic).toContainEqual({ type: 'remove-member', sourceRef: 'D1', memberRef: 'U2' });
  });

  it('调动：A 减员 + B 增员 → 两个确定性操作，无变更单', () => {
    const plan = planSync(
      snap([node('D1', '机票', ['U1', 'U2']), node('D2', '酒店', ['U3'])]),
      snap([node('D1', '机票', ['U1']), node('D2', '酒店', ['U3', 'U2'])]),
    );
    expect(plan.deterministic).toContainEqual({ type: 'remove-member', sourceRef: 'D1', memberRef: 'U2' });
    expect(plan.deterministic).toContainEqual({ type: 'add-member', sourceRef: 'D2', memberRef: 'U2' });
    expect(plan.changeRequests).toHaveLength(0);
  });

  it('合并：成员集中到新 id → merge 变更单 + 数据归属待确认', () => {
    const plan = planSync(
      snap([node('D1', '机票', ['U1', 'U2']), node('D2', '酒店', ['U3'])]),
      snap([node('D3', '机酒事业部', ['U1', 'U2', 'U3'])]),
      { D1: [{ type: 'requirement', id: 'R1', spaceId: 'D1' }], D2: [{ type: 'requirement', id: 'R2', spaceId: 'D2' }] },
    );
    expect(plan.changeRequests).toHaveLength(1);
    expect(plan.changeRequests[0].kind).toBe('merge');
    expect(plan.changeRequests[0].disappearedRefs.sort()).toEqual(['D1', 'D2']);
    expect(plan.changeRequests[0].affectedData).toHaveLength(2);
  });

  it('拆分：成员分散到多 id → split 变更单', () => {
    const plan = planSync(
      snap([node('D1', '大事业部', ['U1', 'U2', 'U3'])]),
      snap([node('D2', '机票部', ['U1', 'U2']), node('D3', '酒店部', ['U3'])]),
    );
    expect(plan.changeRequests[0].kind).toBe('split');
  });

  it('同名不同 id → 视为替换（歧义），不误判为换名', () => {
    const plan = planSync(snap([node('D1', '机票事业部', ['U1'])]), snap([node('D9', '机票事业部', ['U1'])]));
    expect(plan.changeRequests).toHaveLength(1);
    expect(plan.deterministic).toContainEqual({ type: 'create-space', sourceRef: 'D9', name: '机票事业部' });
  });

  it('无变化 → 空计划', () => {
    const s = snap([node('D1', '机票', ['U1'])]);
    const plan = planSync(s, s);
    expect(plan.deterministic).toHaveLength(0);
    expect(plan.changeRequests).toHaveLength(0);
  });

  it('新增节点也生成 member-added（首次同步成员落库的前提）', () => {
    const plan = planSync(snap([]), snap([node('D1', '机票', ['U1', 'U2'])]));
    expect(plan.deterministic).toContainEqual({ type: 'create-space', sourceRef: 'D1', name: '机票' });
    expect(plan.deterministic).toContainEqual({ type: 'add-member', sourceRef: 'D1', memberRef: 'U1' });
    expect(plan.deterministic).toContainEqual({ type: 'add-member', sourceRef: 'D1', memberRef: 'U2' });
  });

  it('消失节点保留原成员去向（合并/拆分分类前提）', () => {
    const d = diffSnapshots(snap([node('D1', '机票', ['U1', 'U2'])]), snap([]));
    expect(d.items.filter((i) => i.kind === 'member-removed')).toHaveLength(2);
  });
});

describe('mergeIdentityLinks 幂等合并', () => {
  it('同 (provider, externalId) 覆盖，新增保留', () => {
    const merged = mergeIdentityLinks(
      [{ provider: 'dingtalk', externalId: 'U1', name: '张三' }],
      [{ provider: 'dingtalk', externalId: 'U1', name: '张三新' }, { provider: 'oidc', externalId: 'S1', name: '张三' }],
    );
    expect(merged).toHaveLength(2);
    expect(merged.find((x) => x.provider === 'dingtalk')?.name).toBe('张三新');
  });
});

const confirmed = (over: Partial<ConfirmedChange> = {}): ConfirmedChange => ({
  id: 'CR1', kind: 'merge', provider: 'hr_sync', disappearedRefs: ['D1', 'D2'],
  affectedData: [{ type: 'requirement', id: 'R1', spaceId: 'D1' }, { type: 'requirement', id: 'R2', spaceId: 'D2' }],
  resolution: { targetSpaceId: 'D3', operatorId: 'U1', decidedAt: '2026-11-29T01:00:00Z' },
  status: 'confirmed', ...over,
});

describe('applyConfirmedChange 执行端', () => {
  it('全成功：数据迁移 + 成员迁移 + 归档，isClean=true', async () => {
    const moved: string[] = [];
    const archived: string[] = [];
    const r = await applyConfirmedChange(confirmed(), {
      moveData: async (t, id, from, to) => { moved.push(`${id}:${from}->${to}`); },
      moveMembership: async (from, to) => { moved.push(`members:${from}->${to}`); },
      archiveSpace: async (s) => { archived.push(s); },
    });
    expect(r.movedData).toBe(2);
    expect(r.archivedSpaces).toBe(2);
    expect(isClean(r)).toBe(true);
    expect(moved).toEqual(['R1:D1->D3', 'R2:D2->D3', 'members:D1->D3', 'members:D2->D3']);
    expect(archived).toEqual(['D1', 'D2']);
  });

  it('部分失败收集错误不中断，归档仍执行', async () => {
    const archived: string[] = [];
    const r = await applyConfirmedChange(confirmed(), {
      moveData: async (_t, id) => { if (id === 'R1') throw new Error('DB error'); },
      archiveSpace: async (s) => { archived.push(s); },
    });
    expect(r.movedData).toBe(1);
    expect(r.archivedSpaces).toBe(2);
    expect(isClean(r)).toBe(false);
    expect(r.errors.some((e) => e.includes('R1'))).toBe(true);
  });

  it('非 confirmed 拒绝执行', async () => {
    const r = await applyConfirmedChange(confirmed({ status: 'pending' as 'confirmed' }), {
      moveData: async () => {}, archiveSpace: async () => {},
    });
    expect(r.movedData).toBe(0);
    expect(r.errors[0]).toContain('confirmed');
  });

  it('缺归属目标拒绝执行', async () => {
    const r = await applyConfirmedChange(confirmed({ resolution: undefined as unknown as ConfirmedChange['resolution'] }), {
      moveData: async () => {}, archiveSpace: async () => {},
    });
    expect(r.errors[0]).toContain('targetSpaceId');
  });

  it('批量执行逐条返回', async () => {
    const rs = await applyConfirmedChanges([confirmed(), confirmed()], {
      moveData: async () => {}, archiveSpace: async () => {},
    });
    expect(rs).toHaveLength(2);
    expect(rs.every(isClean)).toBe(true);
  });
});
