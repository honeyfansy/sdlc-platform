/**
 * @dlc/api 团队多层级 + 模板继承解析测试（fastify.inject，无真实端口）。
 * 覆盖：GET /api/v1/teams/tree 树形端点；POST /teams 多层级（最多两级）+ 模板挂载；
 *      POST /requirements 建需求按「二级 > 一级 > 默认」解析 templateRefId/version。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { assemble, buildApp, MockToolExecutor, type ComposedRuntime } from '../src/index.js';
import { authHeader, loginGlobalAdmin, registerUser } from './helpers.js';

describe('团队多层级 + 模板继承', () => {
  let app: FastifyInstance;
  let runtime: ComposedRuntime;
  let u1 = '';
  let token = '';
  let adminToken = '';
  let rootA = ''; // 一级团队（挂模板）
  let rootB = ''; // 一级团队（不挂模板）
  let childA1 = ''; // 二级：继承一级模板
  let childB1 = ''; // 二级：自己挂模板

  beforeAll(async () => {
    runtime = await assemble({ toolExecutor: new MockToolExecutor() });
    app = await buildApp(runtime);

    const reg = await registerUser(app, 'wangwu');
    u1 = reg.id;
    token = reg.token;

    // 建团队改走全局管理员（requireGlobalAdmin）：种子 admin 登录拿 token。
    adminToken = (await loginGlobalAdmin(app)).token;

    // 自建 org 模板（code=lite），供团队挂载 / 建需求选择
    await app.inject({
      method: 'POST',
      url: '/api/v1/templates',
      headers: authHeader(token),
      payload: {
        code: 'lite',
        name: '精简流程',
        version: 'v1.0.0',
        stages: [{ stageId: 'prepare' }, { stageId: 'develop', reviewRequired: true }],
      },
    });

    // 一级团队 rootA 挂模板 lite
    const a = await app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      headers: authHeader(adminToken),
      payload: { code: 'flight', name: '机票团队', templateCode: 'lite' },
    });
    rootA = (a.json() as { id: string }).id;

    // 一级团队 rootB 不挂模板
    const b = await app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      headers: authHeader(adminToken),
      payload: { code: 'hotel', name: '酒店团队' },
    });
    rootB = (b.json() as { id: string }).id;

    // 二级：childA1 挂在 rootA 下（不挂模板 → 继承 rootA 的 lite）
    const c1 = await app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      headers: authHeader(adminToken),
      payload: { code: 'flight-inner', name: '机票核心小组', parentId: rootA },
    });
    childA1 = (c1.json() as { id: string }).id;

    // 二级：childB1 挂在 rootB 下（自己挂模板）
    const c2 = await app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      headers: authHeader(adminToken),
      payload: {
        code: 'hotel-booking',
        name: '酒店预订小组',
        parentId: rootB,
        templateRefId: 'dlc/default-flow',
        templateRefVersion: 'v1.0.0',
      },
    });
    childB1 = (c2.json() as { id: string }).id;
  });

  afterAll(async () => {
    await app.close();
  });

  it('团队树形端点：一级团队嵌套二级小团队', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/v1/teams/tree' });
    expect(r.statusCode).toBe(200);
    const tree = r.json() as { id: string; parentId?: string; children: { id: string }[] }[];
    expect(tree).toHaveLength(2);

    const root = tree.find((t) => t.id === rootA)!;
    expect(root.parentId).toBeUndefined();
    expect(root.children.map((c) => c.id)).toEqual([childA1]);

    const hotel = tree.find((t) => t.id === rootB)!;
    expect(hotel.children.map((c) => c.id)).toEqual([childB1]);
  });

  it('多层级限制：二级团队不能再建子团队（最多两级）', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      headers: authHeader(adminToken),
      payload: { code: 'flight-inner-2', name: '再下一层', parentId: childA1 },
    });
    expect(r.statusCode).toBe(400);
  });

  it('建需求模板继承：二级没挂模板 → 用一级父团队的模板', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/requirements',
      headers: authHeader(token),
      payload: {
        title: '二级继承一级模板',
        teamId: childA1,
        ownerId: u1,
        stageAssignments: [{ stageId: 'prepare', ownerIds: [u1] }],
      },
    });
    expect(r.statusCode).toBe(200);
    const body = r.json() as { templateRefId: string; templateRefVersion: string };
    expect(body.templateRefId).toBe('dlc/lite'); // 继承 rootA 挂的 lite
    expect(body.templateRefVersion).toBe('v1.0.0');
  });

  it('建需求模板继承：二级自己挂了模板 → 覆盖一级', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/requirements',
      headers: authHeader(token),
      payload: {
        title: '二级覆盖模板',
        teamId: childB1,
        ownerId: u1,
        stageAssignments: [{ stageId: 'prepare', ownerIds: [u1] }],
      },
    });
    const body = r.json() as { templateRefId: string };
    expect(body.templateRefId).toBe('dlc/default-flow'); // 二级自己挂的
  });

  it('建需求模板继承：一级挂了模板 → 用一级自己的', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/requirements',
      headers: authHeader(token),
      payload: {
        title: '一级挂模板',
        teamId: rootA,
        ownerId: u1,
        stageAssignments: [{ stageId: 'prepare', ownerIds: [u1] }],
      },
    });
    const body = r.json() as { templateRefId: string };
    expect(body.templateRefId).toBe('dlc/lite');
  });

  it('建需求模板继承：都没挂模板 → 回退默认 dlc/default-flow', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/requirements',
      headers: authHeader(token),
      payload: {
        title: '无模板需求',
        teamId: rootB,
        ownerId: u1,
        stageAssignments: [{ stageId: 'prepare', ownerIds: [u1] }],
      },
    });
    const body = r.json() as { templateRefId: string; templateRefVersion: string };
    expect(body.templateRefId).toBe('dlc/default-flow');
    expect(body.templateRefVersion).toBe('v1.0.0');
  });

  it('显式选模板（templateId）仍优先于团队挂载', async () => {
    // rootA 挂了 lite，但显式选 default-flow 模板 → 用显式的（团队挂载不覆盖用户显式选择）
    const list = await app.inject({ method: 'GET', url: '/api/v1/templates' });
    const defaultTpl = (list.json() as { code: string; id: string }[]).find((t) => t.code === 'default-flow')!;
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/requirements',
      headers: authHeader(token),
      payload: {
        title: '显式选模板',
        teamId: rootA,
        ownerId: u1,
        templateId: defaultTpl.id,
        stageAssignments: [{ stageId: 'prepare', ownerIds: [u1] }],
      },
    });
    const body = r.json() as { templateRefId: string };
    expect(body.templateRefId).toBe('dlc/default-flow');
  });

  it('团队不存在 → 404（模板解析需要团队）', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/requirements',
      headers: authHeader(token),
      payload: {
        title: '不存在的团队',
        teamId: 'no-such-team',
        ownerId: u1,
        stageAssignments: [{ stageId: 'prepare', ownerIds: [u1] }],
      },
    });
    expect(r.statusCode).toBe(404);
  });

  it('上级团队不存在 → 404', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      headers: authHeader(adminToken),
      payload: { code: 'ghost-child', name: '幽灵子团队', parentId: 'no-such-parent' },
    });
    expect(r.statusCode).toBe(404);
  });
});

describe('父团队 lead 分层权限（二级团队）', () => {
  let app: FastifyInstance;
  let runtime: ComposedRuntime;
  let adminToken = '';
  let parentId = '';
  let childId = '';
  let plead: { id: string; token: string };
  let parentMember: { id: string; token: string };
  let childLead: { id: string; token: string };
  let childMember: { id: string; token: string };

  beforeAll(async () => {
    runtime = await assemble({ toolExecutor: new MockToolExecutor() });
    app = await buildApp(runtime);

    adminToken = (await loginGlobalAdmin(app)).token;
    plead = await registerUser(app, 'plead-user');
    parentMember = await registerUser(app, 'parent-member-user');
    childLead = await registerUser(app, 'child-lead-user');
    childMember = await registerUser(app, 'child-member-user');

    // 一级团队（仅全局管理员可建）
    const p = await app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      headers: authHeader(adminToken),
      payload: { code: 'pgroup', name: '父团队' },
    });
    expect(p.statusCode).toBe(200);
    parentId = (p.json() as { id: string }).id;

    // 管理员立父团队首个 lead（plead）
    const setLead = await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${parentId}/members`,
      headers: authHeader(adminToken),
      payload: { userId: plead.id, role: 'lead' },
    });
    expect(setLead.statusCode).toBe(200);

    // 父团队普通成员（非 lead）：用于验证「非父 lead 建子团队 → 403」
    const addMember = await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${parentId}/members`,
      headers: authHeader(adminToken),
      payload: { userId: parentMember.id, role: 'member' },
    });
    expect(addMember.statusCode).toBe(200);
  });

  afterAll(async () => {
    await app.close();
  });

  it('父团队 lead 建子团队 → 200', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      headers: authHeader(plead.token),
      payload: { code: 'pgroup-child', name: '子团队', parentId },
    });
    expect(r.statusCode).toBe(200);
    const body = r.json() as { id: string; parentId: string };
    expect(body.parentId).toBe(parentId);
    childId = body.id;
  });

  it('非父 lead（父团队普通成员）建子团队 → 403', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      headers: authHeader(parentMember.token),
      payload: { code: 'pgroup-ghost', name: '幽灵子团队', parentId },
    });
    expect(r.statusCode).toBe(403);
  });

  it('父 lead 给子团队设 lead → 200', async () => {
    const r = await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${childId}/members`,
      headers: authHeader(plead.token),
      payload: { userId: childLead.id, role: 'lead' },
    });
    expect(r.statusCode).toBe(200);
    const members = await runtime.org.members.listByTeam(childId);
    expect(members.find((m) => m.userId === childLead.id)?.role).toBe('lead');
  });

  it('父 lead 给子团队加成员 → 200', async () => {
    const r = await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${childId}/members`,
      headers: authHeader(plead.token),
      payload: { userId: childMember.id, role: 'member' },
    });
    expect(r.statusCode).toBe(200);
    const members = await runtime.org.members.listByTeam(childId);
    expect(members.find((m) => m.userId === childMember.id)?.role).toBe('member');
  });

  it('子团队普通成员自升 lead → 403', async () => {
    const r = await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${childId}/members`,
      headers: authHeader(childMember.token),
      payload: { userId: childMember.id, role: 'lead' },
    });
    expect(r.statusCode).toBe(403);
    const members = await runtime.org.members.listByTeam(childId);
    expect(members.find((m) => m.userId === childMember.id)?.role).toBe('member');
  });

  it('父 lead 给子团队委派 subAdmin → 200', async () => {
    const r = await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${childId}/members`,
      headers: authHeader(plead.token),
      payload: { userId: childMember.id, subAdmin: true },
    });
    expect(r.statusCode).toBe(200);
    const members = await runtime.org.members.listByTeam(childId);
    expect(members.find((m) => m.userId === childMember.id)?.subAdmin).toBe(true);
  });
});
