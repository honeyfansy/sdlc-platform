/**
 * G-15 高危操作审批单（WBS 7.2/5.6）仓储测试：
 *  save/get/list 基础读写 + 待批队列过滤 + decide 状态机（pending → approved/rejected）+ 非 pending 裁决抛错。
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
    approverIds: ['u-approver-1', 'u-approver-2'],
    createdAt: '2025-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('ApprovalTicketRepository (InMemory)', () => {
  it('save/get：完整往返，approverIds 数组隔离拷贝', async () => {
    const repo = createInMemoryOrgRepository();
    const ticket = makeTicket('t1', { risk: 'critical' });
    await repo.approvalTickets.save(ticket);

    const got = await repo.approvalTickets.get('t1');
    expect(got).toEqual(ticket);
    expect(got?.approverIds).toEqual(['u-approver-1', 'u-approver-2']);
    // 防外部篡改：改原对象不影响已存副本
    ticket.approverIds.push('u-hacker');
    expect((await repo.approvalTickets.get('t1'))?.approverIds).toEqual([
      'u-approver-1',
      'u-approver-2',
    ]);
    expect(await repo.approvalTickets.get('missing')).toBeUndefined();
  });

  it('list：待批队列按 status/requirementId/approverId 过滤', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.approvalTickets.save(
      makeTicket('t1', { requirementId: 'req-a', approverIds: ['u-approver-1'] }),
    );
    await repo.approvalTickets.save(
      makeTicket('t2', { requirementId: 'req-b', approverIds: ['u-approver-x'], status: 'approved', decision: 'approve' }),
    );
    await repo.approvalTickets.save(
      makeTicket('t3', { requirementId: 'req-b', approverIds: ['u-approver-x'], status: 'rejected', decision: 'reject' }),
    );

    // 全量
    expect(await repo.approvalTickets.list()).toHaveLength(3);
    // 待批队列：仅 pending，且排在最前
    const pending = await repo.approvalTickets.list({ status: 'pending' });
    expect(pending.map((t) => t.id)).toEqual(['t1']);
    // 按需求过滤
    expect(await repo.approvalTickets.list({ requirementId: 'req-b' })).toHaveLength(2);
    // 待我审批：approverIds 包含某审批人
    const mine = await repo.approvalTickets.list({ approverId: 'u-approver-1' });
    expect(mine.map((t) => t.id)).toEqual(['t1']);
  });

  it('decide：approve → approved，记录 decision/comment/decidedAt', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.approvalTickets.save(makeTicket('t1'));

    const decided = await repo.approvalTickets.decide('t1', {
      approverId: 'u-approver-1',
      decision: 'approve',
      comment: '验证产物无异常，同意合并',
    });

    expect(decided.status).toBe('approved');
    expect(decided.decision).toBe('approve');
    expect(decided.comment).toBe('验证产物无异常，同意合并');
    expect(decided.decidedAt).toBeDefined();
    // 持久化一致
    const got = await repo.approvalTickets.get('t1');
    expect(got?.status).toBe('approved');
    expect(got?.decidedAt).toBe(decided.decidedAt);
  });

  it('decide：reject → rejected，且终态不可再裁决（抛 ApprovalTicketStateError）', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.approvalTickets.save(makeTicket('t1'));

    const rejected = await repo.approvalTickets.decide('t1', {
      approverId: 'u-approver-2',
      decision: 'reject',
      comment: '依赖源变更未过安全评审',
    });
    expect(rejected.status).toBe('rejected');
    expect(rejected.decision).toBe('reject');

    // 已终态：approve / reject 均不可再裁决
    await expect(
      repo.approvalTickets.decide('t1', { approverId: 'u-approver-1', decision: 'approve' }),
    ).rejects.toThrow(ApprovalTicketStateError);
    await expect(
      repo.approvalTickets.decide('t1', { approverId: 'u-approver-1', decision: 'reject' }),
    ).rejects.toThrow(ApprovalTicketStateError);
  });

  it('decide：pending 一次性裁决后进入终态，且未决前可裁决', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.approvalTickets.save(makeTicket('t1'));

    // 第一次裁决 approve 生效
    const first = await repo.approvalTickets.decide('t1', {
      approverId: 'u-approver-1',
      decision: 'approve',
    });
    expect(first.status).toBe('approved');
    // 再裁决（即使换人）同样抛状态机错误
    await expect(
      repo.approvalTickets.decide('t1', { approverId: 'u-approver-2', decision: 'reject' }),
    ).rejects.toThrow(ApprovalTicketStateError);
  });

  it('decide：审批单不存在 → 抛 Error（路由层预检 404，这里兜底）', async () => {
    const repo = createInMemoryOrgRepository();
    await expect(
      repo.approvalTickets.decide('nope', { approverId: 'u-approver-1', decision: 'approve' }),
    ).rejects.toThrow('审批单不存在');
  });

  it('decide：comment 可选，空 comment 不写入', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.approvalTickets.save(makeTicket('t1'));
    const decided = await repo.approvalTickets.decide('t1', {
      approverId: 'u-approver-1',
      decision: 'approve',
    });
    expect(decided.comment).toBeUndefined();
  });
});
