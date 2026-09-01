/**
 * @dlc/api 团队维护权限 + 用户状态端点测试（Task 7a，fastify.inject，无真实端口）。
 *
 * 覆盖：
 *  - PUT members 带 subAdmin：非 lead 委派 → 403；lead 委派 → 200 且 subAdmin=true；
 *  - PUT members 带 functionalRole：写入成功；空串清空；
 *  - PATCH users/:id status：非全局管理员 → 403；全局管理员 → 200 且 status 变更 + 脱敏；非法 status → 400；
 *  - I1：加成员需 assertCanMaintainTeam（非子管理员/非 lead → 403；subAdmin → 200）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { assemble, buildApp, MockToolExecutor, type ComposedRuntime } from '../src/index.js';
import { registerUser } from './helpers.js';

interface Actor {
  id: string;
  token: string;
}

describe('团队维护权限与用户状态（Task 7a）', () => {
  let app: FastifyInstance;
  let runtime: ComposedRuntime;
  let teamId = '';
  let lead: Actor;
  let member: Actor;
  let stranger: Actor;
  let newbie: Actor;
  let admin: Actor;

  const auth = (a: Actor): { authorization: string } => ({ authorization: `Bearer ${a.token}` });

  beforeAll(async () => {
    runtime = await assemble({ toolExecutor: new MockToolExecutor(), sessionSecret: 'test-secret' });
    app = await buildApp(runtime);

    lead = await registerUser(app, 'lead-user');
    member = await registerUser(app, 'member-user');
    stranger = await registerUser(app, 'stranger-user');
    newbie = await registerUser(app, 'newbie-user');

    // 全局管理员：assemble 种子 admin（isGlobalAdmin: true，密码 admin123）
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: 'admin123' },
    });
    expect(login.statusCode).toBe(200);
    const lbody = login.json() as { user: { id: string }; token: string };
    admin = { id: lbody.user.id, token: lbody.token };

    const t = await app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      headers: auth(lead),
      payload: { code: 'maint', name: '维护测试团队' },
    });
    teamId = (t.json() as { id: string }).id;

    await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${teamId}/members`,
      headers: auth(lead),
      payload: { userId: lead.id, role: 'lead' },
    });
    await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${teamId}/members`,
      headers: auth(lead),
      payload: { userId: member.id, role: 'member' },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('PUT members 带 subAdmin：非 lead 委派 → 403 且不落库', async () => {
    const r = await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${teamId}/members`,
      headers: auth(member),
      payload: { userId: member.id, subAdmin: true },
    });
    expect(r.statusCode).toBe(403);
    const members = await runtime.org.members.listByTeam(teamId);
    expect(members.find((m) => m.userId === member.id)?.subAdmin).toBeUndefined();
  });

  it('PUT members 带 subAdmin：lead 委派 → 200 且 subAdmin=true', async () => {
    const r = await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${teamId}/members`,
      headers: auth(lead),
      payload: { userId: member.id, subAdmin: true },
    });
    expect(r.statusCode).toBe(200);
    expect((r.json() as { subAdmin: boolean }).subAdmin).toBe(true);
    const members = await runtime.org.members.listByTeam(teamId);
    expect(members.find((m) => m.userId === member.id)?.subAdmin).toBe(true);
  });

  it('PUT members 带 subAdmin：已是 subAdmin 但非 lead 者不能委派第三人 → 403', async () => {
    // 先由 lead 把 member 委派为 subAdmin（幂等），确保该成员已具备 subAdmin 身份但 role 仍为 member。
    const d = await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${teamId}/members`,
      headers: auth(lead),
      payload: { userId: member.id, subAdmin: true },
    });
    expect(d.statusCode).toBe(200);

    // subAdmin（非 lead）对第三人委派 subAdmin：assertCanDelegateSubAdmin 只放行 lead/全局管理员 → 403。
    const r = await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${teamId}/members`,
      headers: auth(member),
      payload: { userId: stranger.id, subAdmin: true },
    });
    expect(r.statusCode).toBe(403);
    const members = await runtime.org.members.listByTeam(teamId);
    expect(members.find((m) => m.userId === stranger.id)?.subAdmin).toBeUndefined();
  });

  it('C2：subAdmin 不能自升 lead → 403 且 role 不变', async () => {
    // member 已是 subAdmin（role 仍为 member）；自升 lead 需 lead/全局管理员 → 403
    const r = await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${teamId}/members`,
      headers: auth(member),
      payload: { userId: member.id, role: 'lead' },
    });
    expect(r.statusCode).toBe(403);
    const members = await runtime.org.members.listByTeam(teamId);
    expect(members.find((m) => m.userId === member.id)?.role).toBe('member');
  });

  it('PUT members 带 functionalRole：写入成功；空串清空', async () => {
    const r1 = await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${teamId}/members`,
      headers: auth(lead),
      payload: { userId: member.id, functionalRole: 'architect' },
    });
    expect(r1.statusCode).toBe(200);
    expect((r1.json() as { functionalRole: string }).functionalRole).toBe('architect');

    const r2 = await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${teamId}/members`,
      headers: auth(lead),
      payload: { userId: member.id, functionalRole: '' },
    });
    expect(r2.statusCode).toBe(200);
    const members = await runtime.org.members.listByTeam(teamId);
    expect(members.find((m) => m.userId === member.id)?.functionalRole).toBeUndefined();
  });

  it('PATCH users/:id status：非全局管理员 → 403', async () => {
    const r = await app.inject({
      method: 'PATCH',
      url: `/api/v1/users/${member.id}`,
      headers: auth(lead),
      payload: { status: 'disabled' },
    });
    expect(r.statusCode).toBe(403);
  });

  it('PATCH users/:id status：全局管理员 → 200 且 status 变更 + 脱敏（无 passwordHash）', async () => {
    const r = await app.inject({
      method: 'PATCH',
      url: `/api/v1/users/${member.id}`,
      headers: auth(admin),
      payload: { status: 'disabled' },
    });
    expect(r.statusCode).toBe(200);
    const body = r.json() as { id: string; status: string; passwordHash?: string };
    expect(body.status).toBe('disabled');
    expect(body.passwordHash).toBeUndefined();
    expect((await runtime.org.users.get(member.id))?.status).toBe('disabled');

    // 恢复 active（供后续用例复用 member token）
    const r2 = await app.inject({
      method: 'PATCH',
      url: `/api/v1/users/${member.id}`,
      headers: auth(admin),
      payload: { status: 'active' },
    });
    expect(r2.statusCode).toBe(200);
  });

  it('PATCH users/:id status：非法 status → 400', async () => {
    const r = await app.inject({
      method: 'PATCH',
      url: `/api/v1/users/${member.id}`,
      headers: auth(admin),
      payload: { status: 'banished' },
    });
    expect(r.statusCode).toBe(400);
  });

  it('I1：非子管理员/非 lead 不能加成员 → 403；subAdmin 可加成员 → 200', async () => {
    // stranger 不是该团队任何角色 → 加成员 403（不再仅 requireAuth）
    const denied = await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${teamId}/members`,
      headers: auth(stranger),
      payload: { userId: newbie.id, role: 'member' },
    });
    expect(denied.statusCode).toBe(403);
    expect((await runtime.org.members.listByTeam(teamId)).find((m) => m.userId === newbie.id)).toBeUndefined();

    // member 已在前序用例被委派为 subAdmin → assertCanMaintainTeam 放行加成员
    const added = await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${teamId}/members`,
      headers: auth(member),
      payload: { userId: newbie.id, role: 'member' },
    });
    expect(added.statusCode).toBe(200);
    expect((added.json() as { role: string }).role).toBe('member');
    expect((await runtime.org.members.listByTeam(teamId)).find((m) => m.userId === newbie.id)?.role).toBe('member');
  });

  it('bootstrap：团队无 lead 时允许建立首个 member 并提升首个 lead；有 lead 后普通成员改 lead → 403', async () => {
    // 独立新团队，避免受既有 lead 团队影响
    const t = await app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      headers: auth(lead),
      payload: { code: 'boot', name: 'Bootstrap 测试团队' },
    });
    expect(t.statusCode).toBe(200);
    const bootTeamId = (t.json() as { id: string }).id;

    // 首个成员以 member 建立（团队此时无 lead）→ bootstrap 态跳过团队级断言 → 200
    const first = await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${bootTeamId}/members`,
      headers: auth(stranger),
      payload: { userId: stranger.id, role: 'member' },
    });
    expect(first.statusCode).toBe(200);

    // 另一个用户把自己提升为 lead → 团队仍无 lead，bootstrap 成功 → 200
    const promote = await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${bootTeamId}/members`,
      headers: auth(newbie),
      payload: { userId: newbie.id, role: 'lead' },
    });
    expect(promote.statusCode).toBe(200);
    expect((await runtime.org.members.listByTeam(bootTeamId)).find((m) => m.userId === newbie.id)?.role).toBe('lead');

    // 现在团队已有 lead，普通成员（stranger）再改 lead → 恢复正常校验 → 403
    const denied = await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${bootTeamId}/members`,
      headers: auth(stranger),
      payload: { userId: stranger.id, role: 'lead' },
    });
    expect(denied.statusCode).toBe(403);
  });
});
