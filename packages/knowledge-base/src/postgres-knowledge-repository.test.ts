/**
 * PostgresKnowledgeLibrary 单元测试（fake pool，不依赖真实 DB）。
 *
 * 覆盖：DDL 幂等建表、save/get/list/search 的 SQL 拼接与行映射、searchSemantic
 * 排序（与 InMemory 共用 rankSemantic）、writeBack 三语义、导入队列与人工 Gate 批准
 * （事务）、确定性抽检、close 只关闭自建 Pool。
 *
 * 真实 Postgres 集成（ensureKnowledgeSchema + 全流程往返）由组合根 @dlc/api compose
 * 接线时验证；本文件用 FakePool 保证单测确定性（无外部依赖、可离线跑）。
 */
import { describe, expect, it } from 'vitest';
import { ensureKnowledgeSchema, PostgresKnowledgeLibrary } from './index.js';

interface QueryResult {
  rows: unknown[];
  rowCount?: number;
}
type Responder = (sql: string, params: unknown[]) => QueryResult;

const EMPTY: QueryResult = { rows: [], rowCount: 0 };

class FakeClient {
  readonly queries: Array<{ sql: string; params: unknown[] }> = [];
  constructor(private readonly responder: Responder) {}
  async query(sql: string, params: unknown[] = []): Promise<QueryResult> {
    this.queries.push({ sql, params });
    return this.responder(sql, params);
  }
  async release(): Promise<void> {}
}

class FakePool {
  readonly queries: Array<{ sql: string; params: unknown[] }> = [];
  readonly clients: FakeClient[] = [];
  ended = false;
  constructor(private readonly responder: Responder = () => EMPTY) {}
  async query(sql: string, params: unknown[] = []): Promise<QueryResult> {
    this.queries.push({ sql, params });
    return this.responder(sql, params);
  }
  async connect(): Promise<FakeClient> {
    const client = new FakeClient(this.responder);
    this.clients.push(client);
    return client;
  }
  async end(): Promise<void> {
    this.ended = true;
  }
}

/** knowledge_entry 行（snake_case + Date，模拟真实 pg 返回）。 */
function entryRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'kb-1',
    title: '机票改签规则',
    content: '允许免费改签一次',
    type: 'guideline',
    space: 'flight',
    tags: ['flight'],
    source_ref: 'artifact:doc-1',
    confidence: 0.8,
    scope: null,
    expires_at: null,
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    updated_at: new Date('2026-01-01T00:00:00.000Z'),
    ...over,
  };
}

/** knowledge_import_item 行。 */
function importRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'imp-1',
    title: '部署指南',
    content: '访问 http://internal/jenkins 且 project=flight 配置',
    space: 'dlc-common',
    source: 'docs/wiki',
    confidence: 0.9,
    type: null,
    tags: ['deploy'],
    imported_at: new Date('2026-01-01T00:00:00.000Z'),
    status: 'pending',
    ...over,
  };
}

describe('PostgresKnowledgeLibrary', () => {
  it('ensureKnowledgeSchema：执行 001-knowledge.sql（knowledge_entry + knowledge_import_item 幂等建表）', async () => {
    const pool = new FakePool();
    await ensureKnowledgeSchema(pool);

    expect(pool.queries).toHaveLength(1);
    expect(pool.queries[0]!.sql).toContain('CREATE TABLE IF NOT EXISTS knowledge_entry');
    expect(pool.queries[0]!.sql).toContain('CREATE TABLE IF NOT EXISTS knowledge_import_item');
  });

  it('save：UPSERT 入参（tags JSON 序列化、可空字段落 null）；get：行映射往返', async () => {
    const pool = new FakePool((sql, params) => {
      if (sql.includes('FROM knowledge_entry') && sql.includes('WHERE id')) {
        // 按 id 参数返回：kb-1 有行，其余（如 missing）无行
        return params[0] === 'kb-1'
          ? { rows: [entryRow({ id: 'kb-1', title: '机票改签', scope: 'team', tags: ['flight'] })] }
          : EMPTY;
      }
      return EMPTY;
    });
    const lib = new PostgresKnowledgeLibrary(pool);

    const saved = await lib.save({
      id: 'kb-1',
      title: '机票改签',
      content: '允许免费改签一次',
      type: 'guideline',
      space: 'flight',
      tags: ['flight'],
      sourceRef: 'artifact:doc-1',
      confidence: 0.8,
      scope: 'team',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(saved.id).toBe('kb-1');
    expect(pool.queries[0]!.sql).toMatch(/INSERT INTO knowledge_entry/);
    expect(pool.queries[0]!.sql).toMatch(/ON CONFLICT \(id\) DO UPDATE/);
    expect(pool.queries[0]!.params).toContain(JSON.stringify(['flight']));

    const got = await lib.get('kb-1');
    expect(got?.id).toBe('kb-1');
    expect(got?.title).toBe('机票改签');
    expect(got?.tags).toEqual(['flight']);
    expect(got?.scope).toBe('team');
    expect(got?.createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(await lib.get('missing')).toBeUndefined();
  });

  it('list：space/type 拼 WHERE 与参数；无过滤取全量', async () => {
    const pool = new FakePool((sql) =>
      sql.includes('FROM knowledge_entry') ? { rows: [entryRow()] } : EMPTY,
    );
    const lib = new PostgresKnowledgeLibrary(pool);

    await lib.list({ space: 'flight', type: 'guideline' });
    expect(pool.queries.at(-1)!.sql).toContain('WHERE space = $1 AND type = $2');
    expect(pool.queries.at(-1)!.params).toEqual(['flight', 'guideline']);

    await lib.list();
    expect(pool.queries.at(-1)!.sql).not.toContain('WHERE');
  });

  it('search：ILIKE 子串匹配（大小写不敏感，命中 title/content/tags）；空串不查库', async () => {
    const pool = new FakePool((sql) =>
      sql.includes('FROM knowledge_entry') ? { rows: [entryRow({ id: 'k1' })] } : EMPTY,
    );
    const lib = new PostgresKnowledgeLibrary(pool);

    const found = await lib.search('FLIGHT');
    expect(found.map((e) => e.id)).toEqual(['k1']);
    expect(pool.queries.at(-1)!.sql).toContain('title ILIKE $1 OR content ILIKE $1 OR tags::text ILIKE $1');
    expect(pool.queries.at(-1)!.params).toEqual(['%FLIGHT%']);

    const before = pool.queries.length;
    expect(await lib.search('   ')).toHaveLength(0);
    expect(pool.queries.length).toBe(before); // 空串直接返回，不查库
  });

  it('searchSemantic：加载全量 + 按相关度排序（标题命中优先，与 InMemory 同序）', async () => {
    const rows = [
      entryRow({ id: 'content-only', title: '酒店政策', content: '改签说明' }),
      entryRow({ id: 'title-hit', title: '机票改签规则', content: '改签说明' }),
    ];
    const pool = new FakePool((sql) =>
      sql.includes('FROM knowledge_entry') ? { rows } : EMPTY,
    );
    const lib = new PostgresKnowledgeLibrary(pool);

    const ids = (await lib.searchSemantic('改签')).map((e) => e.id);
    expect(ids).toEqual(['title-hit', 'content-only']);
    expect(pool.queries.at(-1)!.sql).not.toContain('WHERE'); // 全量加载后在内存排序
  });

  it('writeBack add：INSERT 新条目（id/createdAt/updatedAt 由仓储生成）', async () => {
    const pool = new FakePool();
    const lib = new PostgresKnowledgeLibrary(pool);

    const e = await lib.writeBack({
      action: 'add',
      title: '新知识',
      content: '正文',
      space: 'flight',
      sourceRef: 'artifact:doc-2',
    });
    expect(e.id).toBeTruthy();
    expect(e.type).toBe('general');
    expect(pool.queries[0]!.sql).toMatch(/INSERT INTO knowledge_entry/);
    expect(pool.queries[0]!.params).toContain(JSON.stringify([])); // 无 tags → 空数组
  });

  it('writeBack update：先查后改；目标不存在抛错', async () => {
    // 不存在 → 抛错
    const pool = new FakePool((sql) =>
      sql.includes('FROM knowledge_entry') ? { rows: [] } : EMPTY,
    );
    const lib = new PostgresKnowledgeLibrary(pool);
    await expect(
      lib.writeBack({ action: 'update', entryId: 'no-such', title: 'x', content: 'y', space: 's', sourceRef: 'r' }),
    ).rejects.toThrow('知识条目不存在');

    // 存在 → UPDATE（保留 id/createdAt、刷新 updatedAt）
    const pool2 = new FakePool((sql) =>
      sql.includes('FROM knowledge_entry') ? { rows: [entryRow({ id: 'k1', source_ref: 'src-old', tags: ['a'] })] } : EMPTY,
    );
    const lib2 = new PostgresKnowledgeLibrary(pool2);
    const updated = await lib2.writeBack({
      action: 'update',
      entryId: 'k1',
      title: '新标题',
      content: '新内容',
      space: 'flight',
      sourceRef: 'src-new',
      tags: ['b'],
    });
    expect(updated.id).toBe('k1');
    expect(updated.title).toBe('新标题');
    expect(updated.sourceRef).toBe('src-new');
    expect(pool2.queries.at(-1)!.sql).toMatch(/UPDATE knowledge_entry/);
    expect(pool2.queries.at(-1)!.sql).toContain('WHERE id = $1');
  });

  it('writeBack merge：同 title+space 合并（保留原 sourceRef、tags 并集）；不存在退化为 add', async () => {
    const pool = new FakePool((sql) =>
      sql.includes('FROM knowledge_entry') ? { rows: [entryRow({ id: 'k1', source_ref: 'src-old', tags: ['a'] })] } : EMPTY,
    );
    const lib = new PostgresKnowledgeLibrary(pool);
    const merged = await lib.writeBack({
      action: 'merge',
      title: '机票改签规则',
      space: 'flight',
      content: 'v2 内容',
      sourceRef: 'src-new',
      tags: ['b'],
    });
    expect(merged.id).toBe('k1');
    expect(merged.sourceRef).toBe('src-old'); // 合并保留原来源引用
    expect(merged.tags).toEqual(['a', 'b']); // tags 并集
    expect(pool.queries.at(-1)!.sql).toMatch(/UPDATE knowledge_entry/);

    // 同 title+space 不存在 → 按 add 新增
    const pool2 = new FakePool((sql) =>
      sql.includes('FROM knowledge_entry') ? { rows: [] } : EMPTY,
    );
    const lib2 = new PostgresKnowledgeLibrary(pool2);
    const created = await lib2.writeBack({
      action: 'merge',
      title: '全新主题',
      space: 'hotel',
      content: 'x',
      sourceRef: 'src-3',
    });
    expect(created.id).toBeTruthy();
    expect(pool2.queries.at(-1)!.sql).toMatch(/INSERT INTO knowledge_entry/);
  });

  it('submitImport/importQueue：入队（pending、同 id 幂等覆盖）+ 状态过滤查询', async () => {
    const pool = new FakePool((sql) =>
      sql.includes('FROM knowledge_import_item') ? { rows: [importRow()] } : EMPTY,
    );
    const lib = new PostgresKnowledgeLibrary(pool);

    const ids = await lib.submitImport([
      { id: 'imp-1', title: '部署指南', content: '内容', space: 'dlc-common', source: 'docs/wiki', confidence: 0.9 },
    ]);
    expect(ids).toEqual(['imp-1']);
    expect(pool.queries[0]!.sql).toMatch(/INSERT INTO knowledge_import_item/);
    expect(pool.queries[0]!.sql).toMatch(/ON CONFLICT \(id\) DO UPDATE/);

    const queue = await lib.importQueue();
    expect(queue).toHaveLength(1);
    expect(queue[0]!.id).toBe('imp-1');
    expect(pool.queries.at(-1)!.sql).toContain("status NOT IN ('approved','rejected')");
  });

  it('approveImport：事务内清洗 + 入库 + 标记 approved；无待批项幂等返回空', async () => {
    const pool = new FakePool((sql) => {
      if (sql.includes('FROM knowledge_import_item') && sql.includes('FOR UPDATE')) {
        return { rows: [importRow()] };
      }
      return EMPTY;
    });
    const lib = new PostgresKnowledgeLibrary(pool);

    const approved = await lib.approveImport(['imp-1']);
    expect(approved).toHaveLength(1);
    expect(approved[0]!.content).not.toContain('project=flight'); // 入库前清洗
    expect(approved[0]!.content).not.toContain('http://internal');
    expect(approved[0]!.sourceRef).toBe('docs/wiki');
    expect(approved[0]!.type).toBe('general');

    const clientQueries = pool.clients[0]!.queries.map((q) => q.sql);
    expect(clientQueries[0]).toMatch(/BEGIN/);
    expect(clientQueries.some((sql) => sql.includes('FOR UPDATE'))).toBe(true);
    expect(clientQueries.some((sql) => sql.includes('INSERT INTO knowledge_entry'))).toBe(true);
    expect(clientQueries.some((sql) => sql.includes('UPDATE knowledge_import_item'))).toBe(true);
    expect(clientQueries.at(-1)).toMatch(/COMMIT/);

    // 无待批项（已批准/不存在）→ 幂等返回空
    const pool2 = new FakePool((sql) =>
      sql.includes('FOR UPDATE') ? { rows: [] } : EMPTY,
    );
    const lib2 = new PostgresKnowledgeLibrary(pool2);
    expect(await lib2.approveImport(['imp-1'])).toHaveLength(0);
  });

  it('sampleAudit：确定性 10% 抽检（同 id 恒同结果）', async () => {
    const pending = Array.from({ length: 100 }, (_, i) =>
      importRow({ id: `imp-${String(i).padStart(3, '0')}` }),
    );
    const pool = new FakePool((sql) =>
      sql.includes('FROM knowledge_import_item') ? { rows: pending } : EMPTY,
    );
    const lib = new PostgresKnowledgeLibrary(pool);

    const a = await lib.sampleAudit(0.1);
    const b = await lib.sampleAudit(0.1);
    expect(a.length).toBeGreaterThan(0);
    expect(a.length).toBeLessThan(30);
    expect(a.map((x) => x.id)).toEqual(b.map((x) => x.id));
  });

  it('close：注入的 Pool 不被关闭；自建 Pool 正常 close 不抛错', async () => {
    const pool = new FakePool();
    const lib = new PostgresKnowledgeLibrary(pool);
    await lib.close();
    expect(pool.ended).toBe(false); // 注入的 Pool 生命周期归组合根

    const owned = new PostgresKnowledgeLibrary('postgresql://user:pass@127.0.0.1:5432/dlc');
    await expect(owned.close()).resolves.toBeUndefined();
  });
});
