/**
 * @dlc/api 钉钉通讯录同步测试（mock 钉钉开放平台 HTTP，不落真实网络）。
 *
 * 覆盖（子部门递归同步）：
 *  - POST /api/v1/auth/dingtalk/sync 递归同步全部层级部门：一级（Team.parentId 空）+
 *    二级（Team.parentId = 一级团队 id）；三级及更深不落 Team；
 *  - 团队树形端点：一级团队下正确嵌套二级小团队（三层部门不落 Team）；
 *  - 用户按所属部门挂成员（一级 + 二级部门挂自己团队，三级部门挂最近二级团队）；
 *  - 幂等：二次同步新建统计全 0；未配置 DINGTALK_* → 503。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { assemble, buildApp, MockToolExecutor, type ComposedRuntime } from '../src/index.js';
import { authHeader, registerUser } from './helpers.js';
import type { Team } from '@dlc/org';

/** 钉钉开放平台 mock：按 URL + body.dept_id 返回部门/用户（errcode 0 成功）。 */
function makeDingtalkMock() {
  const requestedDeptIds: number[] = [];
  // 部门树：root(1) → [101 机票团队, 102 酒店团队]
  //   → 101 → [1011 机票核心小组, 1012 机票支付小组]；102 → [1021 酒店预订小组]
  // 第三层：1011 下还有 10111 —— 全层级递归会请求 listsub(1011)/listsub(10111)；
  // 10111 不落 Team，其成员（吴九）挂到最近二级团队 1011
  const subDepts = new Map<number, Array<{ dept_id: number; name: string }>>([
    [
      1,
      [
        { dept_id: 101, name: '机票团队' },
        { dept_id: 102, name: '酒店团队' },
      ],
    ],
    [
      101,
      [
        { dept_id: 1011, name: '机票核心小组' },
        { dept_id: 1012, name: '机票支付小组' },
      ],
    ],
    [102, [{ dept_id: 1021, name: '酒店预订小组' }]],
    [1011, [{ dept_id: 10111, name: '机票核心-深一层' }]],
  ]);
  const usersByDept = new Map<number, Array<{ unionid: string; name: string }>>([
    [
      101,
      [
        { unionid: 'u-101-1', name: '张三' },
        { unionid: 'u-101-2', name: '李四' },
      ],
    ],
    [102, [{ unionid: 'u-102-1', name: '王五' }]],
    [1011, [{ unionid: 'u-1011-1', name: '赵六' }]],
    [1012, [{ unionid: 'u-1012-1', name: '孙七' }]],
    [1021, [{ unionid: 'u-1021-1', name: '周八' }]],
    [10111, [{ unionid: 'u-10111-1', name: '吴九' }]],
  ]);

  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body !== undefined ? JSON.parse(String(init.body)) : {};
    if (url.includes('/v1.0/oauth2/accessToken')) {
      return jsonResponse({ accessToken: 'mock-token' });
    }
    if (url.includes('/topapi/v2/department/listsub')) {
      requestedDeptIds.push(body.dept_id as number);
      return jsonResponse({ errcode: 0, result: subDepts.get(body.dept_id as number) ?? [] });
    }
    if (url.includes('/topapi/v2/user/list')) {
      const deptId = body.dept_id as number;
      return jsonResponse({
        errcode: 0,
        result: { list: usersByDept.get(deptId) ?? [], has_more: false },
      });
    }
    throw new Error(`unexpected dingtalk url: ${url}`);
  });

  return { fetchMock, requestedDeptIds };
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('钉钉通讯录同步（子部门递归 + parent 关系）', () => {
  let app: FastifyInstance;
  let runtime: ComposedRuntime;
  let mock: ReturnType<typeof makeDingtalkMock>;
  let token: string;
  const prevKey = process.env.DINGTALK_APP_KEY;
  const prevSecret = process.env.DINGTALK_APP_SECRET;

  beforeAll(async () => {
    mock = makeDingtalkMock();
    vi.stubGlobal('fetch', mock.fetchMock);
    process.env.DINGTALK_APP_KEY = 'test-key';
    process.env.DINGTALK_APP_SECRET = 'test-secret';
    runtime = await assemble({ toolExecutor: new MockToolExecutor() });
    app = await buildApp(runtime);
    // POST /auth/dingtalk/sync 挂 requireAuth 后，写请求需带 Bearer 头（register 返回 {user,token}）。
    token = (await registerUser(app, 'dingtalk-sync')).token;
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    if (prevKey === undefined) delete process.env.DINGTALK_APP_KEY;
    else process.env.DINGTALK_APP_KEY = prevKey;
    if (prevSecret === undefined) delete process.env.DINGTALK_APP_SECRET;
    else process.env.DINGTALK_APP_SECRET = prevSecret;
    await app.close();
  });

  it('未配置 DINGTALK_* → 503（明确提示，不静默失败）', async () => {
    delete process.env.DINGTALK_APP_KEY;
    delete process.env.DINGTALK_APP_SECRET;
    try {
      const r = await app.inject({ method: 'POST', url: '/api/v1/auth/dingtalk/sync', headers: authHeader(token) });
      expect(r.statusCode).toBe(503);
      const body = r.json() as { ok: boolean; error: { name: string } };
      expect(body.ok).toBe(false);
      expect(body.error.name).toBe('ConfigMissing');
    } finally {
      process.env.DINGTALK_APP_KEY = 'test-key';
      process.env.DINGTALK_APP_SECRET = 'test-secret';
    }
  });

  it('全量同步：一级 + 二级部门都落 Team，parent 关系正确（一级 parent 空、二级 parentId=一级团队 id）', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/v1/auth/dingtalk/sync', headers: authHeader(token) });
    expect(r.statusCode).toBe(200);
    const stats = r.json() as { syncedUsers: number; syncedTeams: number; syncedMembers: number };
    expect(stats.syncedTeams).toBe(5); // 101/102 + 1011/1012/1021（depth<=2；10111 不落 Team）
    expect(stats.syncedUsers).toBe(7); // 2 + 1 + 1 + 1 + 1 + 1(10111)
    expect(stats.syncedMembers).toBe(7);

    const teams = (await app.inject({ method: 'GET', url: '/api/v1/teams' })).json() as Team[];
    const t101 = teams.find((t) => t.code === '101')!;
    const t102 = teams.find((t) => t.code === '102')!;
    const t1011 = teams.find((t) => t.code === '1011')!;
    const t1012 = teams.find((t) => t.code === '1012')!;
    const t1021 = teams.find((t) => t.code === '1021')!;

    // 一级部门：parent 空
    expect(t101.parentId).toBeUndefined();
    expect(t102.parentId).toBeUndefined();
    // 二级部门：parentId = 一级团队 id
    expect(t1011.parentId).toBe(t101.id);
    expect(t1012.parentId).toBe(t101.id);
    expect(t1021.parentId).toBe(t102.id);
  });

  it('团队树形端点：一级团队下嵌套二级小团队（全层级递归请求三层，但三层不落 Team）', async () => {
    const tree = (await app.inject({ method: 'GET', url: '/api/v1/teams/tree' })).json() as Array<{
      code: string;
      parentId?: string;
      children: Array<{ code: string; children: unknown[] }>;
    }>;
    const root101 = tree.find((t) => t.code === '101')!;
    expect(root101.parentId).toBeUndefined();
    expect(root101.children.map((c) => c.code).sort()).toEqual(['1011', '1012']);
    const root102 = tree.find((t) => t.code === '102')!;
    expect(root102.children.map((c) => c.code)).toEqual(['1021']);
    // 全层级递归：第三层部门也会被 listsub（但不落 Team，树仍最多两级）
    expect(mock.requestedDeptIds).toContain(1011);
    expect(mock.requestedDeptIds).toContain(10111);
    const t1011 = root101.children.find((t) => t.code === '1011')!;
    expect(t1011.children).toEqual([]); // 10111 是第三层部门，不落 Team
    const teams = (await app.inject({ method: 'GET', url: '/api/v1/teams' })).json() as Team[];
    expect(teams.find((t) => t.code === '10111')).toBeUndefined();
  });

  it('用户按所属部门挂成员：二级部门挂二级团队、三级部门挂最近二级团队，一级团队只含直属成员', async () => {
    const teams = (await app.inject({ method: 'GET', url: '/api/v1/teams' })).json() as Team[];
    const t101 = teams.find((t) => t.code === '101')!;
    const t1011 = teams.find((t) => t.code === '1011')!;
    const t1021 = teams.find((t) => t.code === '1021')!;

    const m101 = (await app.inject({ method: 'GET', url: `/api/v1/teams/${t101.id}/members` })).json() as {
      user?: { name: string };
    }[];
    expect(m101.map((m) => m.user?.name).sort()).toEqual(['张三', '李四']);

    const m1011 = (await app.inject({ method: 'GET', url: `/api/v1/teams/${t1011.id}/members` })).json() as {
      user?: { name: string };
    }[];
    // 10111（第三层部门，无自己的 team）的成员挂到最近二级团队 1011
    expect(m1011.map((m) => m.user?.name).sort()).toEqual(['吴九', '赵六']);

    const m1021 = (await app.inject({ method: 'GET', url: `/api/v1/teams/${t1021.id}/members` })).json() as {
      user?: { name: string };
    }[];
    expect(m1021.map((m) => m.user?.name)).toEqual(['周八']);
  });

  it('幂等：二次同步新建统计全 0', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/v1/auth/dingtalk/sync', headers: authHeader(token) });
    expect(r.statusCode).toBe(200);
    const stats = r.json() as { syncedUsers: number; syncedTeams: number; syncedMembers: number };
    expect(stats).toEqual({ syncedUsers: 0, syncedTeams: 0, syncedMembers: 0 });
  });
});
