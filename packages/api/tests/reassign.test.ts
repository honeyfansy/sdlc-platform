/**
 * @dlc/api 换人端点集成测试（Task 4，fastify.inject，无真实端口）。
 *
 * 覆盖（校验顺序与简报一致）：
 *  - owner / lead 换负责人成功 + 审计落库；
 *  - 无权者（团队成员非 lead、非成员）→ 403；
 *  - 终态（done）→ 409，且先于权限判定（无权者也得 409 而非 403）；
 *  - 旧人不在名单 / 新人已在名单 / approver 为空换审批人 → 409；
 *  - 接替者非团队成员 → 422；新旧同一人 → 400；
 *  - 换审批人后 approvers 集合更新（旧人移除 / 新人加入 / 仍在者保留，pending 语义）；
 *  - 旧 PUT stage-assignments 非 draft → 409。
 * 阶段 ID 一律用全称（develop/test/architecture/document），禁用旧缩写（dev/req/arch/doc）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { assemble, buildApp, MockToolExecutor, type ComposedRuntime } from '../src/index.js';
import { loginGlobalAdmin } from './helpers.js';

interface Actor {
  id: string;
  token: string;
}

interface StageAssignmentInputLike {
  stageId: string;
  ownerIds: string[];
  approverIds?: string[];
}

describe('换人端点', () => {
  let app: FastifyInstance;
  let runtime: ComposedRuntime;
  let teamId = '';
  let lead: Actor;
  let memberA: Actor;
  let memberB: Actor;
  let memberC: Actor;
  let outsider: Actor;
  let admin: Actor;

  const auth = (a: Actor): { authorization: string } => ({ authorization: `Bearer ${a.token}` });

  beforeAll(async () => {
    runtime = await assemble({ toolExecutor: new MockToolExecutor(), sessionSecret: 'test-secret' });
    app = await buildApp(runtime);

    const register = async (username: string): Promise<Actor> => {
      const r = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { username, password: 'pass123', name: username },
      });
      expect(r.statusCode).toBe(200);
      const body = r.json() as { user: { id: string }; token: string };
      expect(body.token).toBeTruthy();
      return { id: body.user.id, token: body.token };
    };

    lead = await register('lead-user');
    memberA = await register('member-a');
    memberB = await register('member-b');
    memberC = await register('member-c');
    outsider = await register('outsider');
    admin = await loginGlobalAdmin(app);

    const t = await app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      headers: auth(admin),
      payload: { code: 't1', name: '换人测试团队' },
    });
    teamId = (t.json() as { id: string }).id;

    await app.inject({ method: 'PUT', url: `/api/v1/teams/${teamId}/members`, headers: auth(admin), payload: { userId: lead.id, role: 'lead' } });
    await app.inject({ method: 'PUT', url: `/api/v1/teams/${teamId}/members`, headers: auth(lead), payload: { userId: memberA.id, role: 'member' } });
    await app.inject({ method: 'PUT', url: `/api/v1/teams/${teamId}/members`, headers: auth(lead), payload: { userId: memberB.id, role: 'member' } });
    await app.inject({ method: 'PUT', url: `/api/v1/teams/${teamId}/members`, headers: auth(lead), payload: { userId: memberC.id, role: 'member' } });
  });

  afterAll(async () => {
    await app.close();
  });

  const createRequirement = async (
    title: string,
    ownerId: string,
    stageAssignments: StageAssignmentInputLike[],
  ): Promise<string> => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/requirements',
      headers: auth(lead),
      payload: { title, teamId, ownerId, stageAssignments },
    });
    expect(r.statusCode).toBe(200);
    return (r.json() as { id: string }).id;
  };

  const reassign = async (
    reqId: string,
    actor: Actor,
    payload: Record<string, unknown>,
  ): Promise<{ statusCode: number; json: () => Record<string, unknown> }> => {
    const r = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${reqId}/stage-assignments/reassign`,
      headers: auth(actor),
      payload,
    });
    return { statusCode: r.statusCode, json: () => r.json() as Record<string, unknown> };
  };

  it('owner 换负责人成功并落审计', async () => {
    const reqId = await createRequirement('换负责人', lead.id, [
      { stageId: 'develop', ownerIds: [memberA.id], approverIds: [lead.id, memberB.id] },
    ]);
    const r = await reassign(reqId, lead, {
      stageId: 'develop',
      target: 'owner',
      fromUserId: memberA.id,
      toUserId: memberB.id,
      reason: '交接',
    });
    expect(r.statusCode).toBe(200);
    const body = r.json() as {
      assignment: { ownerIds: string[]; approverIds: string[] };
      reassignment: { operatorId: string };
    };
    expect(body.assignment.ownerIds).toEqual([memberB.id]);
    expect(body.assignment.ownerIds).not.toContain(memberA.id);
    expect(body.assignment.approverIds).toEqual([lead.id, memberB.id]);
    expect(body.reassignment.operatorId).toBe(lead.id);

    const audits = await runtime.org.reassignmentAudits.listByRequirement(reqId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      stageId: 'develop',
      target: 'owner',
      fromUserId: memberA.id,
      toUserId: memberB.id,
      reason: '交接',
    });
  });

  it('团队负责人（非需求负责人）可换人', async () => {
    const reqId = await createRequirement('lead 换人', memberA.id, [
      { stageId: 'develop', ownerIds: [memberA.id] },
    ]);
    const r = await reassign(reqId, lead, {
      stageId: 'develop',
      target: 'owner',
      fromUserId: memberA.id,
      toUserId: memberB.id,
      reason: 'lead 委派',
    });
    expect(r.statusCode).toBe(200);
  });

  it('无权者 → 403（团队成员非 lead、非成员）', async () => {
    const reqId = await createRequirement('无权', lead.id, [
      { stageId: 'develop', ownerIds: [memberA.id] },
    ]);
    for (const actor of [memberC, outsider]) {
      const r = await reassign(reqId, actor, {
        stageId: 'develop',
        target: 'owner',
        fromUserId: memberA.id,
        toUserId: memberB.id,
        reason: 'x',
      });
      expect(r.statusCode).toBe(403);
    }
  });

  it('终态 → 409（权限判定之前：无权者也得 409 而非 403）', async () => {
    const reqId = await createRequirement('终态', lead.id, [
      { stageId: 'develop', ownerIds: [memberA.id] },
    ]);
    const req = await runtime.org.requirements.get(reqId);
    await runtime.org.requirements.save({ ...req!, lifecycle: 'done' });
    const r = await reassign(reqId, outsider, {
      stageId: 'develop',
      target: 'owner',
      fromUserId: memberA.id,
      toUserId: memberB.id,
      reason: 'x',
    });
    expect(r.statusCode).toBe(409);
  });

  it('旧人不在名单 / 新人已在名单 / approver 为空换审批人 → 409', async () => {
    const reqId = await createRequirement('名单校验', lead.id, [
      { stageId: 'develop', ownerIds: [memberA.id] },
      { stageId: 'architecture', ownerIds: [memberA.id, memberB.id] },
      { stageId: 'document', ownerIds: [memberA.id] }, // approverIds 缺省 []
    ]);

    const r1 = await reassign(reqId, lead, {
      stageId: 'develop',
      target: 'owner',
      fromUserId: outsider.id,
      toUserId: memberB.id,
      reason: 'x',
    });
    expect(r1.statusCode).toBe(409);

    const r2 = await reassign(reqId, lead, {
      stageId: 'architecture',
      target: 'owner',
      fromUserId: memberA.id,
      toUserId: memberB.id,
      reason: 'x',
    });
    expect(r2.statusCode).toBe(409);

    const r3 = await reassign(reqId, lead, {
      stageId: 'document',
      target: 'approver',
      fromUserId: memberA.id,
      toUserId: memberB.id,
      reason: 'x',
    });
    expect(r3.statusCode).toBe(409);
  });

  it('接替者非团队成员 → 422', async () => {
    const reqId = await createRequirement('非成员', lead.id, [
      { stageId: 'develop', ownerIds: [memberA.id] },
    ]);
    const r = await reassign(reqId, lead, {
      stageId: 'develop',
      target: 'owner',
      fromUserId: memberA.id,
      toUserId: outsider.id,
      reason: 'x',
    });
    expect(r.statusCode).toBe(422);
  });

  it('新旧同一人 → 400', async () => {
    const reqId = await createRequirement('同一人', lead.id, [
      { stageId: 'develop', ownerIds: [memberA.id] },
    ]);
    const r = await reassign(reqId, lead, {
      stageId: 'develop',
      target: 'owner',
      fromUserId: memberA.id,
      toUserId: memberA.id,
      reason: 'x',
    });
    expect(r.statusCode).toBe(400);
  });

  it('换审批人后 approvers 集合更新（旧人移除 / 新人加入 / 仍在者保留，pending 语义）', async () => {
    const reqId = await createRequirement('换审批人', lead.id, [
      { stageId: 'test', ownerIds: [memberB.id], approverIds: [memberA.id, memberB.id] },
    ]);

    // 旧人 memberA 先通过（未全票，不流转）
    const ap1 = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${reqId}/stages/test/approvals`,
      headers: auth(memberA),
      payload: { approverId: memberA.id, decision: 'approve' },
    });
    expect((ap1.json() as { allApproved: boolean; pending: string[] }).pending).toEqual([memberB.id]);

    // 换审批人 memberA → memberC
    const r = await reassign(reqId, lead, {
      stageId: 'test',
      target: 'approver',
      fromUserId: memberA.id,
      toUserId: memberC.id,
      reason: '换审批人',
    });
    expect(r.statusCode).toBe(200);

    // GET approvals：approvers = [memberB, memberC]（旧人移除、新人加入、memberB 保留）
    const a = await app.inject({ method: 'GET', url: `/api/v1/requirements/${reqId}/approvals` });
    const testStage = (a.json() as { stageId: string; approvers: string[]; allApproved: boolean }[]).find(
      (s) => s.stageId === 'test',
    )!;
    expect(testStage.approvers).toEqual([memberB.id, memberC.id]);
    expect(testStage.allApproved).toBe(false);

    // memberB（仍在名单者）通过 → pending 只剩新人 memberC（旧人 memberA 的票不再计入）
    const ap2 = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${reqId}/stages/test/approvals`,
      headers: auth(memberB),
      payload: { approverId: memberB.id, decision: 'approve' },
    });
    expect((ap2.json() as { allApproved: boolean; pending: string[] }).pending).toEqual([memberC.id]);
  });

  it('旧 PUT stage-assignments 非 draft → 409', async () => {
    const reqId = await createRequirement('PUT 收窄', lead.id, [
      { stageId: 'develop', ownerIds: [memberA.id] },
    ]);
    const req = await runtime.org.requirements.get(reqId);
    await runtime.org.requirements.save({ ...req!, lifecycle: 'active' });
    const r = await app.inject({
      method: 'PUT',
      url: `/api/v1/requirements/${reqId}/stage-assignments`,
      headers: auth(lead),
      payload: { stageAssignments: [{ stageId: 'develop', ownerIds: [memberB.id] }] },
    });
    expect(r.statusCode).toBe(409);
  });
});
