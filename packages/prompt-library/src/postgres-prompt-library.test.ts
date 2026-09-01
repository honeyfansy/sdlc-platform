/**
 * PostgresPromptLibrary 集成测试（真实 Postgres，验证"prompt 模板真落库、重启不丢"）。
 *
 * 连接：env TEST_DATABASE_URL 优先，缺省本地开发测试库（dlc/dlc-dev-password@127.0.0.1:5432/dlc_test）。
 * 隔离：beforeAll 幂等建表（ensurePromptSchema），beforeEach 清空表，每测独立。
 * 重点覆盖：save→get 往返一致（tags JSONB / createdAt / updatedAt 保留）、同 id UPSERT 覆盖不新增行、
 * listByStage 过滤 / list 全量、get 不存在 undefined、跨实例（新 Pool）持久化可读、
 * 构造注入三种形态 + close() 只释放自建 Pool。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { ensurePromptSchema, PostgresPromptLibrary } from './postgres-prompt-library.js';
import type { PromptTemplate } from './index.js';

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc_test';

let pool: pg.Pool;

function makeTemplate(over: Partial<PromptTemplate>): PromptTemplate {
  return {
    id: 'req/v1',
    name: '需求阶段模板',
    stageId: 'requirement',
    version: 'v1.0.0',
    content: '你是需求分析师……',
    ...over,
  };
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  await ensurePromptSchema(pool);
});

beforeEach(async () => {
  await pool.query('DELETE FROM prompt_template');
});

afterAll(async () => {
  await pool.end();
});

describe('PostgresPromptLibrary（真实 Postgres 集成）', () => {
  it('save→get 往返一致（tags JSONB 深层相等，createdAt/updatedAt ISO 保留）', async () => {
    const lib = new PostgresPromptLibrary(pool);
    const t = makeTemplate({
      tags: ['requirements', 'zh'],
      createdAt: '2025-01-01T00:00:00.000Z',
      updatedAt: '2025-02-01T12:30:45.000Z',
    });
    await lib.save(t);

    const got = await lib.get('req/v1');
    expect(got).toBeDefined();
    expect(got!.id).toBe('req/v1');
    expect(got!.stageId).toBe('requirement');
    expect(got!.version).toBe('v1.0.0');
    expect(got!.name).toBe('需求阶段模板');
    expect(got!.content).toBe(t.content);
    expect(got!.tags).toEqual(['requirements', 'zh']);
    expect(got!.createdAt).toBe('2025-01-01T00:00:00.000Z');
    expect(got!.updatedAt).toBe('2025-02-01T12:30:45.000Z');
  });

  it('同 id 覆盖保存（UPSERT：不新增行，字段全量覆盖）', async () => {
    const lib = new PostgresPromptLibrary(pool);
    await lib.save(makeTemplate({}));
    await lib.save(makeTemplate({ name: '改名后', version: 'v2.0.0', content: '新正文', tags: ['x'] }));

    const got = await lib.get('req/v1');
    expect(got!.name).toBe('改名后');
    expect(got!.version).toBe('v2.0.0');
    expect(got!.content).toBe('新正文');
    expect(got!.tags).toEqual(['x']);

    const { rows } = await pool.query<{ c: number }>(
      'SELECT count(*)::int AS c FROM prompt_template WHERE id = $1',
      ['req/v1'],
    );
    expect(rows[0]!.c).toBe(1); // 仍是同一行
  });

  it('无 tags / 无时间戳：读回时可选字段省略', async () => {
    const lib = new PostgresPromptLibrary(pool);
    await lib.save(makeTemplate({ id: 'plain' }));
    const got = await lib.get('plain');
    expect(got!.tags).toBeUndefined();
    expect(got!.createdAt).toBeUndefined();
    expect(got!.updatedAt).toBeUndefined();
  });

  it('listByStage 按阶段过滤；list 全量', async () => {
    const lib = new PostgresPromptLibrary(pool);
    await lib.save(makeTemplate({ id: 'req/v1', stageId: 'requirement' }));
    await lib.save(makeTemplate({ id: 'req/v2', stageId: 'requirement', name: '模板2' }));
    await lib.save(makeTemplate({ id: 'test/v1', stageId: 'test' }));

    const req = await lib.listByStage('requirement');
    expect(req.map((t) => t.id).sort()).toEqual(['req/v1', 'req/v2']);
    expect(req.every((t) => t.stageId === 'requirement')).toBe(true);

    const all = await lib.list();
    expect(all).toHaveLength(3);
  });

  it('get 不存在返回 undefined', async () => {
    const lib = new PostgresPromptLibrary(pool);
    expect(await lib.get('req/none')).toBeUndefined();
  });

  it('持久化验证：save 后新实例（新 Pool）可读到 —— 真落库，非内存', async () => {
    const lib1 = new PostgresPromptLibrary(pool);
    const t = makeTemplate({ id: 'persist/v1', tags: ['p'] });
    await lib1.save(t);

    // 全新独立 Pool（另一个连接池）构造的新实例，不共享任何内存状态
    const pool2 = new pg.Pool({ connectionString: TEST_DATABASE_URL });
    try {
      const lib2 = new PostgresPromptLibrary(pool2);
      const got = await lib2.get('persist/v1');
      expect(got).toBeDefined();
      expect(got!.tags).toEqual(['p']);

      // 直接查库佐证：行确实存在且完整
      const { rows } = await pool.query<{ c: number }>(
        'SELECT count(*)::int AS c FROM prompt_template WHERE id = $1',
        ['persist/v1'],
      );
      expect(rows[0]!.c).toBe(1);
    } finally {
      await pool2.end();
    }
  });

  it('构造注入：连接串 / 配置对象 / 注入 Pool 均可工作；close() 只释放自建 Pool', async () => {
    const t = makeTemplate({ id: 'ctor/v1' });

    // 连接串自建
    const libStr = new PostgresPromptLibrary(TEST_DATABASE_URL);
    await libStr.save(t);
    await libStr.close();

    // 配置对象自建（显式 connectionString）
    const libCfg = new PostgresPromptLibrary({ connectionString: TEST_DATABASE_URL });
    expect((await libCfg.get('ctor/v1'))!.id).toBe('ctor/v1');
    await libCfg.close();

    // 注入 Pool：close() 不应关闭注入的 Pool（组合根生命周期）
    const libInj = new PostgresPromptLibrary(pool);
    await libInj.save(makeTemplate({ id: 'ctor/v2' }));
    await libInj.close();
    expect((await libInj.get('ctor/v2'))!.id).toBe('ctor/v2');
    // 全局 pool 仍可用（close 未误关）
    await pool.query('SELECT 1');
  });
});
