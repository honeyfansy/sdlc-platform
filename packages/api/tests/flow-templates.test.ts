/**
 * @dlc/api flow 流程模板端点测试（fastify.inject，无真实端口）：
 *   POST /api/v1/flow-templates（保存 draft）→ PUT /:id（更新）→ DELETE /:id（删除）
 *   → POST /:id/publish（draft→in-review→active 发布流转，F-1004/F-1005 门禁）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { FlowTemplate, StageNode } from '@dlc/contracts';
import { assemble, buildApp, MockToolExecutor, type ComposedRuntime } from '../src/index.js';
import { authHeader, registerUser } from './helpers.js';

/** 平台合法拓扑（8 节点：7 必做 + test-strategy 可选；与 orc-config canonicalTemplate 一致） */
function validNodes(): StageNode[] {
  return [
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
      dependsOn: [{ nodeId: 'requirement', waitFor: 'all' }],
      optional: true,
      mode: 'ai',
    },
    {
      stageId: 'test-case',
      libraryRef: 'test-case',
      dependsOn: [
        { nodeId: 'requirement', waitFor: 'all' },
        { nodeId: 'architecture', waitFor: 'all' },
        { nodeId: 'test-strategy', waitFor: 'all', optional: true },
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
  ];
}

/** URL 路径参数编码：flow 模板 id 可含斜杠（team/qa、dlc/default-flow），:id 路径参数需 %2F 编码 */
const enc = (id: string): string => encodeURIComponent(id);

describe('flow 流程模板 CRUD + 发布流转', () => {
  let app: FastifyInstance;
  let runtime: ComposedRuntime;
  let token = '';

  beforeAll(async () => {
    runtime = await assemble({ toolExecutor: new MockToolExecutor() });
    app = await buildApp(runtime);
    token = (await registerUser(app, 'flow-admin')).token;
  });

  afterAll(async () => {
    await app.close();
  });

  it('POST 保存 draft：status 强制 draft；列表可查；?id= 过滤', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/flow-templates',
      headers: authHeader(token),
      payload: {
        id: 'team/qa',
        version: 'v1.0.0',
        name: 'QA 流程',
        scope: 'team',
        nodes: validNodes(),
        changelog: '初始草稿',
      },
    });
    expect(created.statusCode).toBe(200);
    const tpl = created.json() as FlowTemplate;
    expect(tpl.id).toBe('team/qa');
    expect(tpl.status).toBe('draft'); // 新建一律 draft
    expect(tpl.changelog).toBe('初始草稿');
    expect(tpl.nodes).toHaveLength(8);

    const list = await app.inject({ method: 'GET', url: '/api/v1/flow-templates' });
    const ids = (list.json() as { id: string }[]).map((t) => t.id);
    expect(ids).toContain('team/qa');
    expect(ids).toContain('dlc/default-flow'); // assemble 预置的 active 默认模板仍在列

    const filtered = await app.inject({ method: 'GET', url: '/api/v1/flow-templates?id=team/qa' });
    const only = filtered.json() as FlowTemplate[];
    expect(only).toHaveLength(1);
    expect(only[0]!.id).toBe('team/qa');
  });

  it('POST 缺省 id/version：服务端生成 flow/{uuid} + v1.0.0', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/flow-templates',
      headers: authHeader(token),
      payload: { name: '自动 id', nodes: validNodes() },
    });
    expect(created.statusCode).toBe(200);
    const tpl = created.json() as FlowTemplate;
    expect(tpl.id.startsWith('flow/')).toBe(true);
    expect(tpl.version).toBe('v1.0.0');
    expect(tpl.scope).toBe('team');
  });

  it('POST 同 id@version 重复 → 409；非法 libraryRef / 空 nodes → 400', async () => {
    const dup = await app.inject({
      method: 'POST',
      url: '/api/v1/flow-templates',
      headers: authHeader(token),
      payload: { id: 'team/qa', version: 'v1.0.0', name: '重复', nodes: validNodes() },
    });
    expect(dup.statusCode).toBe(409);

    const badLib = await app.inject({
      method: 'POST',
      url: '/api/v1/flow-templates',
      headers: authHeader(token),
      payload: {
        name: '坏库引用',
        nodes: [{ stageId: 'x', libraryRef: 'not-a-stage', dependsOn: [] }],
      },
    });
    expect(badLib.statusCode).toBe(400);

    const noNodes = await app.inject({
      method: 'POST',
      url: '/api/v1/flow-templates',
      headers: authHeader(token),
      payload: { name: '空节点', nodes: [] },
    });
    expect(noNodes.statusCode).toBe(400);
  });

  it('PUT 更新：name/nodes 覆盖、状态不变；缺 version → 400；不存在 → 404', async () => {
    const upd = await app.inject({
      method: 'PUT',
      url: `/api/v1/flow-templates/${enc('team/qa')}`,
      headers: authHeader(token),
      payload: { version: 'v1.0.0', name: 'QA 流程 v2', nodes: validNodes() },
    });
    expect(upd.statusCode).toBe(200);
    const updated = upd.json() as FlowTemplate;
    expect(updated.name).toBe('QA 流程 v2');
    expect(updated.status).toBe('draft'); // PUT 不改状态

    const noVersion = await app.inject({
      method: 'PUT',
      url: `/api/v1/flow-templates/${enc('team/qa')}`,
      headers: authHeader(token),
      payload: { name: 'x' },
    });
    expect(noVersion.statusCode).toBe(400);

    const missing = await app.inject({
      method: 'PUT',
      url: `/api/v1/flow-templates/${enc('team/ghost')}`,
      headers: authHeader(token),
      payload: { version: 'v1.0.0', name: 'x' },
    });
    expect(missing.statusCode).toBe(404);
  });

  it('publish：draft → in-review → active；active 不可重复发布 → 409', async () => {
    const r1 = await app.inject({
      method: 'POST',
      url: `/api/v1/flow-templates/${enc('team/qa')}/publish`,
      headers: authHeader(token),
      payload: { version: 'v1.0.0' },
    });
    expect(r1.statusCode).toBe(200);
    expect((r1.json() as { status: string }).status).toBe('in-review');

    const r2 = await app.inject({
      method: 'POST',
      url: `/api/v1/flow-templates/${enc('team/qa')}/publish`,
      headers: authHeader(token),
      payload: { version: 'v1.0.0' },
    });
    expect(r2.statusCode).toBe(200);
    expect((r2.json() as { status: string }).status).toBe('active');

    const again = await app.inject({
      method: 'POST',
      url: `/api/v1/flow-templates/${enc('team/qa')}/publish`,
      headers: authHeader(token),
      payload: { version: 'v1.0.0' },
    });
    expect(again.statusCode).toBe(409); // INVALID_TRANSITION：active 不可重复发布
  });

  it('publish 新版本 active 后旧 active 转 superseded（F-1004）', async () => {
    // v2 从草稿一路发布到 active
    await app.inject({
      method: 'POST',
      url: '/api/v1/flow-templates',
      headers: authHeader(token),
      payload: { id: 'team/qa', version: 'v2.0.0', name: 'QA v2', nodes: validNodes() },
    });
    await app.inject({
      method: 'POST',
      url: `/api/v1/flow-templates/${enc('team/qa')}/publish`,
      headers: authHeader(token),
      payload: { version: 'v2.0.0' },
    });
    const r2 = await app.inject({
      method: 'POST',
      url: `/api/v1/flow-templates/${enc('team/qa')}/publish`,
      headers: authHeader(token),
      payload: { version: 'v2.0.0' },
    });
    expect(r2.statusCode).toBe(200);

    const list = await app.inject({ method: 'GET', url: '/api/v1/flow-templates?id=team/qa' });
    const byVersion = new Map((list.json() as FlowTemplate[]).map((t) => [t.version, t.status]));
    expect(byVersion.get('v2.0.0')).toBe('active');
    expect(byVersion.get('v1.0.0')).toBe('superseded'); // 旧 active → superseded

    // 仓储层佐证（同一 TemplateRepository 实例）
    expect((await runtime.templateRepository.get('team/qa', 'v1.0.0'))!.status).toBe('superseded');
    expect((await runtime.templateRepository.get('team/qa', 'v2.0.0'))!.status).toBe('active');
  });

  it('publish in-review 校验不过（依赖环）→ 422，状态保持 in-review', async () => {
    const cyclic = await app.inject({
      method: 'POST',
      url: '/api/v1/flow-templates',
      headers: authHeader(token),
      payload: {
        id: 'team/cycle',
        version: 'v1.0.0',
        name: '有环模板',
        nodes: [
          { stageId: 'a', libraryRef: 'requirement', dependsOn: [{ nodeId: 'b', waitFor: 'all' }] },
          { stageId: 'b', libraryRef: 'architecture', dependsOn: [{ nodeId: 'a', waitFor: 'all' }] },
        ],
      },
    });
    expect(cyclic.statusCode).toBe(200);

    // draft → in-review 不触发 F-1005
    const toReview = await app.inject({
      method: 'POST',
      url: `/api/v1/flow-templates/${enc('team/cycle')}/publish`,
      headers: authHeader(token),
      payload: { version: 'v1.0.0' },
    });
    expect(toReview.statusCode).toBe(200);

    // in-review → active：F-1005 必须通过
    const toActive = await app.inject({
      method: 'POST',
      url: `/api/v1/flow-templates/${enc('team/cycle')}/publish`,
      headers: authHeader(token),
      payload: { version: 'v1.0.0' },
    });
    expect(toActive.statusCode).toBe(422);
    expect(JSON.stringify(toActive.json())).toContain('依赖环');

    const still = await app.inject({ method: 'GET', url: '/api/v1/flow-templates?id=team/cycle' });
    expect((still.json() as FlowTemplate[])[0]!.status).toBe('in-review');
  });

  it('publish 未保存/未知版本 → 404；缺 version → 400', async () => {
    const missing = await app.inject({
      method: 'POST',
      url: `/api/v1/flow-templates/${enc('team/ghost')}/publish`,
      headers: authHeader(token),
      payload: { version: 'v1.0.0' },
    });
    expect(missing.statusCode).toBe(404);

    const noVersion = await app.inject({
      method: 'POST',
      url: `/api/v1/flow-templates/${enc('team/qa')}/publish`,
      headers: authHeader(token),
      payload: {},
    });
    expect(noVersion.statusCode).toBe(400);
  });

  it('DELETE：?version= 删单版本；缺省删该 id 全部版本；不存在 → 404', async () => {
    const delOne = await app.inject({
      method: 'DELETE',
      url: `/api/v1/flow-templates/${enc('team/cycle')}?version=v1.0.0`,
      headers: authHeader(token),
    });
    expect(delOne.statusCode).toBe(200);
    expect((delOne.json() as { deleted: number }).deleted).toBe(1);

    const gone = await app.inject({ method: 'GET', url: '/api/v1/flow-templates?id=team/cycle' });
    expect((gone.json() as FlowTemplate[])).toHaveLength(0);

    // 全部删除（无 version）：team/qa 现存 v1.0.0(superseded) + v2.0.0(active)
    const delAll = await app.inject({ method: 'DELETE', url: `/api/v1/flow-templates/${enc('team/qa')}`, headers: authHeader(token) });
    expect(delAll.statusCode).toBe(200);
    expect((delAll.json() as { deleted: number }).deleted).toBe(2);
    const allGone = await app.inject({ method: 'GET', url: '/api/v1/flow-templates?id=team/qa' });
    expect((allGone.json() as FlowTemplate[])).toHaveLength(0);

    // 不存在 → 404
    const missing = await app.inject({ method: 'DELETE', url: `/api/v1/flow-templates/${enc('team/qa')}`, headers: authHeader(token) });
    expect(missing.statusCode).toBe(404);
  });
});
