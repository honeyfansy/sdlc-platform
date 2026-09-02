/**
 * @dlc/api 组织域审批闭环测试（fastify.inject，无真实端口、无 OpenHands）。
 * 验证「全票通过才流转」：prepare 双审批人，一人通过不放行，两人全票才放行到下一阶段。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { FlowTemplate } from '@dlc/contracts';
import { assemble, buildApp, MockToolExecutor, type ComposedRuntime } from '../src/index.js';
import { authHeader, loginGlobalAdmin, registerUser } from './helpers.js';

describe('org 审批闭环', () => {
  let app: FastifyInstance;
  let runtime: ComposedRuntime;
  let u1 = '';
  let u2 = '';
  let token = '';
  let token2 = '';
  let adminToken = '';
  let teamId = '';
  let reqId = '';

  beforeAll(async () => {
    runtime = await assemble({ toolExecutor: new MockToolExecutor() });
    app = await buildApp(runtime);

    const a1 = await registerUser(app, 'zhangsan');
    const a2 = await registerUser(app, 'lisi');
    u1 = a1.id;
    u2 = a2.id;
    token = a1.token;
    token2 = a2.token;

    // 建团队改走全局管理员（requireGlobalAdmin）：种子 admin 登录拿 token。
    adminToken = (await loginGlobalAdmin(app)).token;

    const t = await app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      headers: authHeader(adminToken),
      payload: { code: 'flight', name: '机票团队' },
    });
    teamId = (t.json() as { id: string }).id;

    await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${teamId}/members`,
      headers: authHeader(adminToken),
      payload: { userId: u1, role: 'lead' },
    });
    await app.inject({
      method: 'PUT',
      url: `/api/v1/teams/${teamId}/members`,
      headers: authHeader(token),
      payload: { userId: u2, role: 'member' },
    });

    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/requirements',
      headers: authHeader(token),
      payload: {
        title: '审批测试需求',
        teamId,
        ownerId: u1,
        stageAssignments: [
          { stageId: 'prepare', ownerIds: [u1], approverIds: [u1, u2] },
          { stageId: 'requirement', ownerIds: [u2], approverIds: [u1] },
        ],
      },
    });
    reqId = (r.json() as { id: string }).id;
  });

  afterAll(async () => {
    await app.close();
  });

  it('启动 → prepare needs-review；双审批人全票通过才流转到 requirement', async () => {
    const start = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${reqId}/start`,
      headers: authHeader(token),
    });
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
      headers: authHeader(token),
      payload: { approverId: u1, decision: 'approve' },
    });
    const r1 = ap1.json() as { allApproved: boolean; pending: string[] };
    expect(r1.allApproved).toBe(false);
    expect(r1.pending).toEqual([u2]);

    // 替他人身份提交（I2）：u1 用 u2 的 approverId 代投 → 403（身份与登录不一致）
    const forged = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${reqId}/stages/prepare/approvals`,
      headers: authHeader(token),
      payload: { approverId: u2, decision: 'approve' },
    });
    expect(forged.statusCode).toBe(403);

    // u2 通过（本人身份）→ 全票 → 放行
    const ap2 = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${reqId}/stages/prepare/approvals`,
      headers: authHeader(token2),
      payload: { approverId: u2, decision: 'approve' },
    });
    const r2 = ap2.json() as { allApproved: boolean; advanced: boolean };
    expect(r2.allApproved).toBe(true);
    expect(r2.advanced).toBe(true);

    // pipeline：prepare done，requirement 已推进（needs-review，因 requirement humanGate 开启）
    const pipe = await app.inject({ method: 'GET', url: `/api/v1/projects/${reqId}/pipeline` });
    const stages = (pipe.json() as { stages: Record<string, { status: string }> }).stages;
    expect(stages.prepare.status).toBe('done');
    expect(stages.requirement.status).toBe('needs-review');
  });

  it('流程模板定制：创建模板 + 建需求选模板带出 flow id（code 映射 dlc/{code}）@version', async () => {
    const tpl = await app.inject({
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
      headers: authHeader(token),
      payload: {
        title: '模板需求',
        teamId,
        ownerId: u1,
        templateId: tplId,
        stageAssignments: [{ stageId: 'prepare', ownerIds: [u1] }],
      },
    });
    const body = req.json() as { templateRefId: string; templateRefVersion: string };
    // 缺口①：统一存 flow 的 FlowTemplate id（org code 'lite' ↔ flow id 'dlc/lite'）
    expect(body.templateRefId).toBe('dlc/lite');
    expect(body.templateRefVersion).toBe('v1.0.0');
  });

  it('模板 CRUD：PUT 更新 + DELETE 软删除 + GET /flow-templates 只读列表', async () => {
    // 创建
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/templates',
      headers: authHeader(token),
      payload: { code: 'crud', name: 'CRUD 模板', stages: [{ stageId: 'prepare' }] },
    });
    expect(created.statusCode).toBe(200);
    const tpl = created.json() as { id: string; code: string };
    expect(tpl.code).toBe('crud');

    // PUT 更新（name + stages 重定义，code 保留）
    const upd = await app.inject({
      method: 'PUT',
      url: `/api/v1/templates/${tpl.id}`,
      headers: authHeader(token),
      payload: { name: 'CRUD 模板 v2', stages: [{ stageId: 'prepare' }, { stageId: 'develop', reviewRequired: true }] },
    });
    expect(upd.statusCode).toBe(200);
    const updated = upd.json() as { name: string; code: string; stages: { stageId: string; reviewRequired: boolean }[] };
    expect(updated.name).toBe('CRUD 模板 v2');
    expect(updated.code).toBe('crud');
    expect(updated.stages).toHaveLength(2);
    expect(updated.stages.find((s) => s.stageId === 'develop')?.reviewRequired).toBe(true);

    // PUT 不存在 → 404
    const missing = await app.inject({
      method: 'PUT',
      url: '/api/v1/templates/ghost',
      headers: authHeader(token),
      payload: { name: 'x' },
    });
    expect(missing.statusCode).toBe(404);

    // DELETE 软删除 → list(true) 不再返回
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/v1/templates/${tpl.id}`,
      headers: authHeader(token),
    });
    expect(del.statusCode).toBe(200);
    expect((del.json() as { ok: boolean; disabled: boolean }).disabled).toBe(true);
    const list = await app.inject({ method: 'GET', url: '/api/v1/templates' });
    expect((list.json() as { code: string }[]).map((t) => t.code)).not.toContain('crud');

    // ?includeDisabled=true → 返回全部（含软删除模板，供配置台切换回启用）
    const allList = await app.inject({ method: 'GET', url: '/api/v1/templates?includeDisabled=true' });
    expect((allList.json() as { code: string }[]).map((t) => t.code)).toContain('crud');

    // DELETE 不存在 → 404
    const delMissing = await app.inject({
      method: 'DELETE',
      url: '/api/v1/templates/ghost',
      headers: authHeader(token),
    });
    expect(delMissing.statusCode).toBe(404);

    // GET /flow-templates 只读列表：默认模板在列；?id= 过滤
    const flowList = await app.inject({ method: 'GET', url: '/api/v1/flow-templates' });
    expect(flowList.statusCode).toBe(200);
    const flowIds = (flowList.json() as { id: string }[]).map((t) => t.id);
    expect(flowIds).toContain('dlc/default-flow');
    const filtered = await app.inject({ method: 'GET', url: '/api/v1/flow-templates?id=dlc/default-flow' });
    expect((filtered.json() as { id: string }[]).every((t) => t.id === 'dlc/default-flow')).toBe(true);
  });

  it('缺口①：建需求选非默认模板 → start 后 pipeline 阶段集合 = 模板阶段集合（与默认模板不同）', async () => {
    // 1) 向流程模板仓库注册非默认 FlowTemplate（8 阶段：7 必做 + test-strategy，无 code-review 小循环；
    //    F-1005 要求必做阶段齐备，故非默认模板 = 默认模板去掉 code-review 的结构）
    const customFlow: FlowTemplate = {
      id: 'dlc/slim',
      version: 'v1.0.0',
      name: '精简流程',
      scope: 'team',
      status: 'active',
      nodes: [
        { stageId: 'prepare', libraryRef: 'prepare', dependsOn: [], optional: false, mode: 'manual' },
        {
          stageId: 'requirement',
          libraryRef: 'requirement',
          dependsOn: [{ nodeId: 'prepare', waitFor: 'all' }],
          optional: false,
          mode: 'manual',
        },
        {
          stageId: 'architecture',
          libraryRef: 'architecture',
          dependsOn: [{ nodeId: 'requirement', waitFor: 'all' }],
          optional: false,
          mode: 'manual',
        },
        {
          stageId: 'test-strategy',
          libraryRef: 'test-strategy',
          dependsOn: [{ nodeId: 'requirement', waitFor: 'any' }],
          optional: true,
          mode: 'ai',
        },
        {
          stageId: 'test-case',
          libraryRef: 'test-case',
          dependsOn: [
            { nodeId: 'requirement', waitFor: 'all' },
            { nodeId: 'architecture', waitFor: 'all' },
            { nodeId: 'test-strategy', waitFor: 'any', optional: true },
          ],
          optional: false,
          mode: 'ai',
        },
        {
          stageId: 'develop',
          libraryRef: 'develop',
          dependsOn: [{ nodeId: 'architecture', waitFor: 'all' }],
          optional: false,
          mode: 'ai',
        },
        {
          stageId: 'test',
          libraryRef: 'test',
          dependsOn: [
            { nodeId: 'develop', waitFor: 'all' },
            { nodeId: 'test-case', waitFor: 'all' },
          ],
          optional: false,
          mode: 'ai',
        },
        {
          stageId: 'document',
          libraryRef: 'document',
          dependsOn: [{ nodeId: 'test', waitFor: 'all' }],
          optional: false,
          mode: 'ai',
        },
      ],
    };
    await runtime.templateRepository.save(customFlow);

    // 2) 创建 org 模板（code=slim，阶段与 flow 模板一致）→ 建需求选该模板
    const tpl = await app.inject({
      method: 'POST',
      url: '/api/v1/templates',
      headers: authHeader(token),
      payload: {
        code: 'slim',
        name: '精简流程',
        version: 'v1.0.0',
        stages: customFlow.nodes.map((n) => ({ stageId: n.stageId })),
      },
    });
    expect(tpl.statusCode).toBe(200);
    const tplId = (tpl.json() as { id: string }).id;

    const req = await app.inject({
      method: 'POST',
      url: '/api/v1/requirements',
      headers: authHeader(token),
      payload: {
        title: '选非默认模板的需求',
        teamId,
        ownerId: u1,
        templateId: tplId,
        stageAssignments: [{ stageId: 'prepare', ownerIds: [u1] }],
      },
    });
    const reqBody = req.json() as { id: string; templateRefId: string };
    expect(reqBody.templateRefId).toBe('dlc/slim');

    // 3) start → pipeline 阶段集合 = 自定义模板节点集合（8 阶段，与默认模板 9 阶段不同）
    const start = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${reqBody.id}/start`,
      headers: authHeader(token),
    });
    expect(start.statusCode).toBe(200);

    const pipe = await app.inject({
      method: 'GET',
      url: `/api/v1/projects/${reqBody.id}/pipeline`,
    });
    expect(pipe.statusCode).toBe(200);
    const pipeline = pipe.json() as { templateRef: { id: string; version: string }; stages: Record<string, { status: string }> };
    expect(pipeline.templateRef).toEqual({ id: 'dlc/slim', version: 'v1.0.0' });
    expect(Object.keys(pipeline.stages).sort()).toEqual(customFlow.nodes.map((n) => n.stageId).sort());
    expect(Object.keys(pipeline.stages)).toContain('test-strategy');
  });
});
