/**
 * #11 多审批人语义（全票/过半）：ApprovalTicket.decide 按 approvalRule 定案。
 * 覆盖：any（缺省向后兼容，任一裁决即定案）、majority（过半 approve 通过）、
 * unanimous（全票 approve 通过，任一 reject 立即驳回）、投票全量留痕、
 * 重复投票 / 名单外投票校验。
 * 被测对象：createInMemoryOrgRepository 装配出的 approvalTickets 子仓储。
 */
import { describe, expect, it } from 'vitest';
import { createInMemoryOrgRepository } from '../src/inmemory-org-repository.js';
import { ApprovalTicketStateError } from '../src/org-repository.js';
import type { ApprovalTicket } from '../src/types.js';

function makeTicket(id: string, overrides: Partial<ApprovalTicket> = {}): ApprovalTicket {
  return {
    id,
    requirementId: 'req-1',
    operation: 'merge-artifact',
    risk: 'high',
    description: '合并 AI 产物到主干',
    status: 'pending',
    requesterId: 'u-requester',
    approverIds: ['u-a', 'u-b', 'u-c'],
    createdAt: '2025-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe("approvalRule: 'any'（任一裁决即定案，缺省向后兼容）", () => {
  it('缺省规则（不传 approvalRule）：首裁 approve → approved / reject → rejected', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.approvalTickets.save(makeTicket('t1'));
    const ok = await repo.approvalTickets.decide('t1', { approverId: 'u-a', decision: 'approve' });
    expect(ok.status).toBe('approved');
    expect(ok.decision).toBe('approve');

    await repo.approvalTickets.save(makeTicket('t2'));
    const no = await repo.approvalTickets.decide('t2', { approverId: 'u-a', decision: 'reject' });
    expect(no.status).toBe('rejected');
    expect(no.decision).toBe('reject');
  });

  it('显式 any：任一裁决即定案，定案后他人再裁决抛状态机错', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.approvalTickets.save(makeTicket('t1', { approvalRule: 'any' }));
    const decided = await repo.approvalTickets.decide('t1', { approverId: 'u-b', decision: 'approve' });
    expect(decided.status).toBe('approved');
    await expect(
      repo.approvalTickets.decide('t1', { approverId: 'u-c', decision: 'approve' }),
    ).rejects.toThrow(ApprovalTicketStateError);
  });
});

describe("approvalRule: 'majority'（过半 approve 通过）", () => {
  it('3 人：2 approve 1 reject → 第三票定案 approved，且前两票仍 pending', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.approvalTickets.save(makeTicket('t1', { approvalRule: 'majority' }));
    await repo.approvalTickets.decide('t1', { approverId: 'u-a', decision: 'approve' });
    await repo.approvalTickets.decide('t1', { approverId: 'u-b', decision: 'reject' });
    // 1 approve / 1 reject：未过半，仍待决
    expect((await repo.approvalTickets.get('t1'))?.status).toBe('pending');

    const decided = await repo.approvalTickets.decide('t1', {
      approverId: 'u-c',
      decision: 'approve',
    });
    expect(decided.status).toBe('approved');
    expect(decided.decision).toBe('approve');
    expect(decided.approvals).toHaveLength(3);
  });

  it('3 人：仅 1 approve → rejected', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.approvalTickets.save(makeTicket('t1', { approvalRule: 'majority' }));
    await repo.approvalTickets.decide('t1', { approverId: 'u-a', decision: 'approve' });
    await repo.approvalTickets.decide('t1', { approverId: 'u-b', decision: 'reject' });
    const decided = await repo.approvalTickets.decide('t1', { approverId: 'u-c', decision: 'reject' });
    expect(decided.status).toBe('rejected');
    expect(decided.decision).toBe('reject');
  });

  it('2 人：1 approve 未过半 → pending；2 approve → approved', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.approvalTickets.save(
      makeTicket('t1', { approvalRule: 'majority', approverIds: ['u-a', 'u-b'] }),
    );
    await repo.approvalTickets.decide('t1', { approverId: 'u-a', decision: 'approve' });
    expect((await repo.approvalTickets.get('t1'))?.status).toBe('pending');

    const decided = await repo.approvalTickets.decide('t1', { approverId: 'u-b', decision: 'approve' });
    expect(decided.status).toBe('approved');
  });

  it('2 人：1 approve 1 reject → rejected（无法过半）', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.approvalTickets.save(
      makeTicket('t1', { approvalRule: 'majority', approverIds: ['u-a', 'u-b'] }),
    );
    await repo.approvalTickets.decide('t1', { approverId: 'u-a', decision: 'approve' });
    const decided = await repo.approvalTickets.decide('t1', { approverId: 'u-b', decision: 'reject' });
    expect(decided.status).toBe('rejected');
  });
});

describe("approvalRule: 'unanimous'（全票 approve 通过）", () => {
  it('3 人全 approve → 第三票定案 approved（前两票 pending）', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.approvalTickets.save(makeTicket('t1', { approvalRule: 'unanimous' }));
    await repo.approvalTickets.decide('t1', { approverId: 'u-a', decision: 'approve' });
    expect((await repo.approvalTickets.get('t1'))?.status).toBe('pending');
    await repo.approvalTickets.decide('t1', { approverId: 'u-b', decision: 'approve' });
    expect((await repo.approvalTickets.get('t1'))?.status).toBe('pending');

    const decided = await repo.approvalTickets.decide('t1', { approverId: 'u-c', decision: 'approve' });
    expect(decided.status).toBe('approved');
    expect(decided.approvals).toHaveLength(3);
  });

  it('任一 reject → 立即 rejected（无需等全部裁决）', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.approvalTickets.save(makeTicket('t1', { approvalRule: 'unanimous' }));
    await repo.approvalTickets.decide('t1', { approverId: 'u-a', decision: 'approve' });
    const decided = await repo.approvalTickets.decide('t1', { approverId: 'u-b', decision: 'reject' });
    expect(decided.status).toBe('rejected');
    // 终态后剩余审批人不可再裁决
    await expect(
      repo.approvalTickets.decide('t1', { approverId: 'u-c', decision: 'approve' }),
    ).rejects.toThrow(ApprovalTicketStateError);
  });
});

describe('多审批人投票校验与留痕', () => {
  it('投票全量留痕：approvals 记录每个审批人/裁决/意见/时间', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.approvalTickets.save(makeTicket('t1', { approvalRule: 'unanimous' }));
    await repo.approvalTickets.decide('t1', { approverId: 'u-a', decision: 'approve', comment: 'OK' });
    await repo.approvalTickets.decide('t1', { approverId: 'u-b', decision: 'approve' });
    const t = await repo.approvalTickets.get('t1');
    expect(t?.approvals?.map((v) => v.approverId)).toEqual(['u-a', 'u-b']);
    expect(t?.approvals?.[0]?.comment).toBe('OK');
    expect(t?.approvals?.[0]?.decidedAt).toBeDefined();
    expect(t?.status).toBe('pending'); // 尚未定案，票照常累积
  });

  it('同一审批人重复投票 → ApprovalTicketStateError', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.approvalTickets.save(makeTicket('t1', { approvalRule: 'majority' }));
    await repo.approvalTickets.decide('t1', { approverId: 'u-a', decision: 'approve' });
    await expect(
      repo.approvalTickets.decide('t1', { approverId: 'u-a', decision: 'reject' }),
    ).rejects.toThrow(ApprovalTicketStateError);
  });

  it('不在审批名单的人投票 → Error', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.approvalTickets.save(makeTicket('t1', { approvalRule: 'majority' }));
    await expect(
      repo.approvalTickets.decide('t1', { approverId: 'u-outsider', decision: 'approve' }),
    ).rejects.toThrow('不在审批名单');
  });

  it('定案后投票全量保留（含意见），decision/decidedAt 为聚合结果', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.approvalTickets.save(makeTicket('t1', { approvalRule: 'unanimous' }));
    await repo.approvalTickets.decide('t1', { approverId: 'u-a', decision: 'approve', comment: 'a-ok' });
    await repo.approvalTickets.decide('t1', { approverId: 'u-b', decision: 'approve' });
    await repo.approvalTickets.decide('t1', { approverId: 'u-c', decision: 'approve', comment: 'c-ok' });
    const t = await repo.approvalTickets.get('t1');
    expect(t?.status).toBe('approved');
    expect(t?.decision).toBe('approve');
    expect(t?.decidedAt).toBeDefined();
    expect(t?.approvals).toHaveLength(3);
    expect(t?.approvals?.[2]?.comment).toBe('c-ok');
  });
});
