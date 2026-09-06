/**
 * @dlc/api F1 知识库桥接测试：POST /api/v1/knowledge/archive（document 阶段归档产物 → 知识库条目）。
 *
 * 覆盖：
 *  - 归档清单（archive/ 文件列表）→ 每条写入知识库条目（type=doc-archive，space 隔离）；
 *  - 重复归档同清单 → save UPSERT 幂等（条目数不变，updatedAt 刷新）；
 *  - 校验失败：files 为空 / 缺 space / 缺 path|content → 400；
 *  - space 强制语义双模式：分流模式（Routing 注入）list/search 缺 ?space= → 400；
 *    单库模式（默认 InMemory 注入）不传 ?space= 仍 200（向后兼容）。
 */
import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { InMemoryKnowledgeLibrary, RoutingKnowledgeLibrary } from '@dlc/knowledge-base';
import { assemble, buildApp, type ComposedRuntime } from '../src/index.js';
import { authHeader, registerUser } from './helpers.js';

interface ArchiveFile {
  path: string;
  title?: string;
  content: string;
}

function archivePayload(space: string, files: ArchiveFile[]): unknown {
  return { space, projectId: 'pkg-doc-1', stageId: 'document', source: 'doc-archive', files };
}

describe('F1 document 归档 → 知识库桥接（POST /api/v1/knowledge/archive）', () => {
  async function setup(): Promise<{ app: FastifyInstance; runtime: ComposedRuntime; token: string }> {
    const runtime = await assemble();
    const app = await buildApp(runtime);
    const { token } = await registerUser(app, 'archiver');
    return { app, runtime, token };
  }

  it('归档清单 → 每条写入知识库条目（type=doc-archive，space 隔离，来源可检索）', async () => {
    const { app, token } = await setup();
    const payload = archivePayload('flight', [
      { path: 'archive/adr-001.md', title: 'ADR-001 订单域拆分', content: '# ADR-001\n拆分为独立服务。' },
      { path: 'archive/tech-spec.md', title: '技术规格', content: '# 技术规格\nAPI 契约见附录。' },
    ]);
    const res = await app.inject({ method: 'POST', url: '/api/v1/knowledge/archive', headers: authHeader(token), payload });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { archived: number; space: string; projectId: string; entries: { id: string; type: string; sourceRef: string }[] };
    expect(body.archived).toBe(2);
    expect(body.space).toBe('flight');
    expect(body.projectId).toBe('pkg-doc-1');
    expect(body.entries.every((e) => e.type === 'doc-archive')).toBe(true);
    expect(body.entries.map((e) => e.sourceRef)).toContain('doc-archive/archive/adr-001.md');

    // 写入后可在知识库按 space 列出
    const list = await app.inject({ method: 'GET', url: '/api/v1/knowledge?space=flight' });
    expect(list.statusCode).toBe(200);
    const listed = list.json() as { items: { id: string; title: string }[]; total: number };
    expect(listed.total).toBe(2);
    expect(listed.items).toHaveLength(2);
    expect(listed.items.map((e) => e.title)).toEqual(expect.arrayContaining(['ADR-001 订单域拆分', '技术规格']));

    // 关键词检索命中归档内容（按 space 路由后强制显式 space：?space= 必填）
    const search = await app.inject({ method: 'GET', url: '/api/v1/knowledge/search?q=订单域&space=flight' });
    expect(search.statusCode).toBe(200);
    expect((search.json() as { title: string }[]).some((e) => e.title === 'ADR-001 订单域拆分')).toBe(true);
  });

  it('重复归档同清单 → 幂等（条目数不变）', async () => {
    const { app, token } = await setup();
    const payload = archivePayload('hotel', [
      { path: 'archive/guide.md', title: '入住指南', content: '# 入住指南\n14:00 后入住。' },
    ]);
    await app.inject({ method: 'POST', url: '/api/v1/knowledge/archive', headers: authHeader(token), payload });
    const again = await app.inject({ method: 'POST', url: '/api/v1/knowledge/archive', headers: authHeader(token), payload });
    expect(again.statusCode).toBe(200);
    expect((again.json() as { archived: number }).archived).toBe(1);

    const list = await app.inject({ method: 'GET', url: '/api/v1/knowledge?space=hotel' });
    const listed = list.json() as { items: unknown[]; total: number };
    expect(listed.total).toBe(1);
    expect(listed.items).toHaveLength(1);
  });

  it('校验失败：files 为空 / 缺 space / 缺 path|content → 400', async () => {
    const { app, token } = await setup();
    const noFiles = await app.inject({
      method: 'POST',
      url: '/api/v1/knowledge/archive',
      headers: authHeader(token),
      payload: { space: 's' },
    });
    expect(noFiles.statusCode).toBe(400);

    const noSpace = await app.inject({
      method: 'POST',
      url: '/api/v1/knowledge/archive',
      headers: authHeader(token),
      payload: { files: [{ path: 'a.md', content: 'x' }] },
    });
    expect(noSpace.statusCode).toBe(400);

    const noPath = await app.inject({
      method: 'POST',
      url: '/api/v1/knowledge/archive',
      headers: authHeader(token),
      payload: { space: 's', files: [{ content: 'x' }] },
    });
    expect(noPath.statusCode).toBe(400);

    const noContent = await app.inject({
      method: 'POST',
      url: '/api/v1/knowledge/archive',
      headers: authHeader(token),
      payload: { space: 's', files: [{ path: 'a.md' }] },
    });
    expect(noContent.statusCode).toBe(400);
  });

  it('单库模式（默认 InMemory 注入）向后兼容：list / search 不传 ?space= 仍 200', async () => {
    // setup() 走 assemble() 缺省 → InMemoryKnowledgeLibrary（非 Routing，未启用按 space 分流）。
    // 该模式下 ?space= 可选：不带 space 的 list/search 不得 400（回归保护）。
    const { app } = await setup();
    const list = await app.inject({ method: 'GET', url: '/api/v1/knowledge' });
    expect(list.statusCode).toBe(200);
    expect((list.json() as { items: unknown[]; total: number }).total).toBe(0);

    const search = await app.inject({ method: 'GET', url: '/api/v1/knowledge/search?q=订单域' });
    expect(search.statusCode).toBe(200);
    expect(search.json() as unknown[]).toEqual([]);

    // ?q= 必填校验与模式无关，仍 400
    const searchNoQ = await app.inject({ method: 'GET', url: '/api/v1/knowledge/search?space=flight' });
    expect(searchNoQ.statusCode).toBe(400);
  });

  it('按 space 分流（Routing 注入）强制显式 space：list / search 缺 ?space= → 400', async () => {
    // 组合根注入 RoutingKnowledgeLibrary（flight → InMemory，其余 → fallback InMemory）= 分流模式。
    // 该模式下 ?space= 必填：缺 space 的 list/search 无法定位目标实现 → 400。
    const routing = new RoutingKnowledgeLibrary({
      routes: [{ space: 'flight', library: new InMemoryKnowledgeLibrary() }],
      fallback: new InMemoryKnowledgeLibrary(),
    });
    const runtime = await assemble({ knowledgeLibrary: routing });
    const app = await buildApp(runtime);

    const listNoSpace = await app.inject({ method: 'GET', url: '/api/v1/knowledge' });
    expect(listNoSpace.statusCode).toBe(400);
    const searchNoSpace = await app.inject({ method: 'GET', url: '/api/v1/knowledge/search?q=订单域' });
    expect(searchNoSpace.statusCode).toBe(400);

    // 带上显式 ?space= 即正常（分流到目标实现，空库返回空列表/空检索）
    const listWithSpace = await app.inject({ method: 'GET', url: '/api/v1/knowledge?space=flight' });
    expect(listWithSpace.statusCode).toBe(200);
    const searchWithSpace = await app.inject({
      method: 'GET',
      url: '/api/v1/knowledge/search?q=订单域&space=flight',
    });
    expect(searchWithSpace.statusCode).toBe(200);
  });
});
