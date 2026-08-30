/**
 * @dlc/api 组织域审批闭环测试（fastify.inject，无真实端口、无 OpenHands）。
 * 验证「全票通过才流转」：prepare 双审批人，一人通过不放行，两人全票才放行到下一阶段。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { assemble, buildApp, MockToolExecutor } from '../src/index.js';

describe('org 审批闭环', () => {
  let app: FastifyInstance;
  let u1 = '';
  let u2 = '';
  let teamId = '';
  let reqId = '';

  beforeAll(async () => {
    const runtime = await assemble({ toolExecutor: new MockToolExecutor() });
    app = buildApp(runtime);

    const register = async (username: string): Promise<string> => {
      const r = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { username, password: 'pass123', name: username },
      });
      return (r.json() as { id: string }).id;
    };
    u1 = await register('zhangsan');
    u2 = await register('lisi');

    const t = await app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      payload: { code: 'flight', name: '机票团队' },
    });
    teamId = (t.json() as { id: string }).id;

    await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${teamId}/members`,
      payload: { userId: u1, role: 'lead' },
    });
    await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${teamId}/members`,
      payload: { userId: u2, role: 'member' },
    });

    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/requirements',
      payload: {
        title: '审批测试需求',
        teamId,
        ownerId: u1,
        stageAssignments: [
          { stageId: 'prepare', ownerIds: [u1], approverIds: [u1, u2] },
          { stageId: 'req', ownerIds: [u2], approverIds: [u1] },
        ],
      },
    });
    reqId = (r.json() as { id: string }).id;
  });

  afterAll(async () => {
    await app.close();
  });

  it('启动 → prepare needs-review；双审批人全票通过才流转到 req', async () => {
    const start = await app.inject({ method: 'POST', url: `/api/v1/requirements/${reqId}/start` });
    expect(start.statusCode).toBe(200);

    // 审批状态：prepare 双审批人，均未通过
    const a0 = await app.inject({ method: 'GET', url: `/api/v1/requirements/${reqId}/approvals` });
    const prepare0 = (a0.json() as { stageId: string; approvers: string[]; allApproved: boolean }[]).find(
      (s) => s.stageId === 'prepare',
    )!;
    expect(prepare0.approvers).toEqual([u1, u2]);
    expect(prepare0.allApproved).toBe(false);

    // u1 通过 → 未全票，还差 u2
    const ap1 = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${reqId}/stages/prepare/approvals`,
      payload: { approverId: u1, decision: 'approve' },
    });
    const r1 = ap1.json() as { allApproved: boolean; pending: string[] };
    expect(r1.allApproved).toBe(false);
    expect(r1.pending).toEqual([u2]);

    // 非确认人提交 → 403
    const stranger = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${reqId}/stages/prepare/approvals`,
      payload: { approverId: 'nobody', decision: 'approve' },
    });
    expect(stranger.statusCode).toBe(403);

    // u2 通过 → 全票 → 放行
    const ap2 = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${reqId}/stages/prepare/approvals`,
      payload: { approverId: u2, decision: 'approve' },
    });
    const r2 = ap2.json() as { allApproved: boolean; advanced: boolean };
    expect(r2.allApproved).toBe(true);
    expect(r2.advanced).toBe(true);

    // pipeline：prepare done，req 已推进（needs-review，因 req humanGate 开启）
    const pipe = await app.inject({ method: 'GET', url: `/api/v1/projects/${reqId}/pipeline` });
    const stages = (pipe.json() as { stages: Record<string, { status: string }> }).stages;
    expect(stages.prepare.status).toBe('done');
    expect(stages.req.status).toBe('needs-review');
  });

  it('流程模板定制：创建模板 + 建需求选模板带出 code@version', async () => {
    const tpl = await app.inject({
      method: 'POST',
      url: '/api/v1/templates',
      payload: {
        code: 'lite',
        name: '精简流程',
        version: 'v1.0.0',
        stages: [{ stageId: 'prepare' }, { stageId: 'dev', reviewRequired: true }],
      },
    });
    expect(tpl.statusCode).toBe(200);
    const tplId = (tpl.json() as { id: string }).id;

    // 列表应含默认模板 + 新模板
    const list = await app.inject({ method: 'GET', url: '/api/v1/templates' });
    const names = (list.json() as { code: string }[]).map((t) => t.code);
    expect(names).toContain('lite');
    expect(names).toContain('default-flow');

    const req = await app.inject({
      method: 'POST',
      url: '/api/v1/requirements',
      payload: {
        title: '模板需求',
        teamId,
        ownerId: u1,
        templateId: tplId,
        stageAssignments: [{ stageId: 'prepare', ownerIds: [u1] }],
      },
    });
    const body = req.json() as { templateRefId: string; templateRefVersion: string };
    expect(body.templateRefId).toBe('lite');
    expect(body.templateRefVersion).toBe('v1.0.0');
  });
});
