/**
 * PostgresTemplateRepository 集成测试（真实 Postgres，验证"配置即数据"真落库、重启不丢）。
 *
 * 连接：env TEST_DATABASE_URL 优先，缺省本地开发库（dlc/dlc-dev-password@127.0.0.1:5432/dlc）。
 * 隔离：beforeAll 幂等建表（ensureFlowTemplateSchema），beforeEach 清空表，每测独立。
 * 重点覆盖：save→get 往返、同 id@version UPSERT 覆盖、list 过滤 + 版本新→旧排序、
 * get 不存在 undefined、nodes JSONB 往返一致、跨实例（新 Pool）持久化可读。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { canonicalTemplate, cfg, dep, makeTemplate, node } from './helpers.js';
import {
  ensureFlowTemplateSchema,
  PostgresTemplateRepository,
} from '../src/postgres-template-repository.js';

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc_test';

let pool: pg.Pool;

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  await ensureFlowTemplateSchema(pool);
});

beforeEach(async () => {
  await pool.query('DELETE FROM flow_template');
});

afterAll(async () => {
  await pool.end();
});

describe('PostgresTemplateRepository（真实 Postgres 集成）', () => {
  it('save→get 往返一致（nodes JSONB 深层相等，changelog/时间戳保留）', async () => {
    const repo = new PostgresTemplateRepository(pool);
    const t = canonicalTemplate('team/a', 'v1.0.0', 'active');
    const withMeta = {
      ...t,
      changelog: 'v1 初始',
      createdAt: '2025-01-01T00:00:00.000Z',
      updatedAt: '2025-02-01T12:30:45.000Z',
    };
    await repo.save(withMeta);

    const got = await repo.get('team/a', 'v1.0.0');
    expect(got).toBeDefined();
    expect(got!.id).toBe('team/a');
    expect(got!.version).toBe('v1.0.0');
    expect(got!.name).toBe(withMeta.name);
    expect(got!.scope).toBe('team');
    expect(got!.status).toBe('active');
    expect(got!.nodes).toEqual(withMeta.nodes); // JSONB 往返：深层相等
    expect(got!.changelog).toBe('v1 初始');
    expect(got!.createdAt).toBe('2025-01-01T00:00:00.000Z');
    expect(got!.updatedAt).toBe('2025-02-01T12:30:45.000Z');
  });

  it('同 id@version 覆盖保存（UPSERT：不新增行，字段全量覆盖）', async () => {
    const repo = new PostgresTemplateRepository(pool);
    const v1 = canonicalTemplate('team/b', 'v1.0.0', 'draft');
    await repo.save(v1);
    await repo.save({ ...v1, name: '改名后', status: 'in-review', changelog: '覆盖说明' });

    const got = await repo.get('team/b', 'v1.0.0');
    expect(got!.name).toBe('改名后');
    expect(got!.status).toBe('in-review');
    expect(got!.changelog).toBe('覆盖说明');

    const { rows } = await pool.query<{ c: number }>(
      'SELECT count(*)::int AS c FROM flow_template WHERE id = $1',
      ['team/b'],
    );
    expect(rows[0]!.c).toBe(1); // 仍是同一行
  });

  it('list 按 id 过滤 + 版本新→旧排序（数值语义：v10 > v9 > v2 > v1）', async () => {
    const repo = new PostgresTemplateRepository(pool);
    await repo.save(canonicalTemplate('team/c', 'v1.0.0'));
    await repo.save(canonicalTemplate('team/c', 'v2.0.0'));
    await repo.save(canonicalTemplate('team/c', 'v10.0.0'));
    await repo.save(canonicalTemplate('team/c', 'v9.0.0'));
    await repo.save(canonicalTemplate('team/d', 'v1.0.0')); // 另一 id，应被过滤

    const onlyC = await repo.list('team/c');
    expect(onlyC.map((t) => t.version)).toEqual(['v10.0.0', 'v9.0.0', 'v2.0.0', 'v1.0.0']);

    const all = await repo.list();
    expect(all).toHaveLength(5);
  });

  it('get 不存在返回 undefined', async () => {
    const repo = new PostgresTemplateRepository(pool);
    expect(await repo.get('team/none', 'v9.9.9')).toBeUndefined();
  });

  it('复杂 nodes（dependsOn/optional/mode/config）JSONB 往返一致', async () => {
    const repo = new PostgresTemplateRepository(pool);
    const t = makeTemplate({
      id: 'team/e',
      version: 'v1.0.0',
      nodes: [
        node('prepare', 'prepare'),
        node('requirement', 'requirement', [dep('prepare')], {
          config: cfg({ artifactTypes: ['requirements.md'], promptRef: 'req/v2' }),
        }),
        node('test-strategy', 'test-strategy', [dep('requirement', { waitFor: 'any' })], {
          optional: true,
          mode: 'ai',
        }),
      ],
    });
    await repo.save(t);

    const got = await repo.get('team/e', 'v1.0.0');
    expect(got).toBeDefined();
    expect(got!.nodes).toEqual(t.nodes);
    expect(got!.nodes[1]!.config).toEqual({ artifactTypes: ['requirements.md'], promptRef: 'req/v2' });
    expect(got!.nodes[2]!.dependsOn).toEqual([{ nodeId: 'requirement', waitFor: 'any' }]);
  });

  it('持久化验证：save 后新实例（新 Pool）可读到 —— 真落库，非内存', async () => {
    const repo1 = new PostgresTemplateRepository(pool);
    const t = canonicalTemplate('team/f', 'v1.0.0', 'active');
    await repo1.save(t);

    // 全新独立 Pool（另一个连接池）构造的新实例，不共享任何内存状态
    const pool2 = new pg.Pool({ connectionString: TEST_DATABASE_URL });
    try {
      const repo2 = new PostgresTemplateRepository(pool2);
      const got = await repo2.get('team/f', 'v1.0.0');
      expect(got).toBeDefined();
      expect(got!.nodes).toEqual(t.nodes);

      // 直接查库佐证：行确实存在且完整
      const { rows } = await pool.query<{ c: number }>(
        'SELECT count(*)::int AS c FROM flow_template WHERE id = $1',
        ['team/f'],
      );
      expect(rows[0]!.c).toBe(1);
    } finally {
      await pool2.end();
    }
  });

  it('构造注入：连接串 / 配置对象 / 注入 Pool 均可工作；close() 只释放自建 Pool', async () => {
    const t = canonicalTemplate('team/g', 'v1.0.0');

    // 连接串自建
    const repoStr = new PostgresTemplateRepository(TEST_DATABASE_URL);
    await repoStr.save(t);
    await repoStr.close();

    // 配置对象自建（显式 connectionString）
    const repoCfg = new PostgresTemplateRepository({ connectionString: TEST_DATABASE_URL });
    expect((await repoCfg.get('team/g', 'v1.0.0'))!.id).toBe('team/g');
    await repoCfg.close();

    // 注入 Pool：close() 不应关闭注入的 Pool（组合根生命周期）
    const repoInj = new PostgresTemplateRepository(pool);
    await repoInj.save({ ...t, id: 'team/g2' });
    await repoInj.close();
    expect((await repoInj.get('team/g2', 'v1.0.0'))!.id).toBe('team/g2');
    // 全局 pool 仍可用（close 未误关）
    await pool.query('SELECT 1');
  });

  it('无参构造：DATABASE_URL env 兜底（缺省走默认连接串）', async () => {
    const prev = process.env.DATABASE_URL;
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    try {
      const repo = new PostgresTemplateRepository();
      await repo.save(canonicalTemplate('team/h', 'v1.0.0'));
      expect((await repo.get('team/h', 'v1.0.0'))!.version).toBe('v1.0.0');
      await repo.close();
    } finally {
      if (prev === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = prev;
      }
    }
  });

  it('delete：删除指定 id@version 版本行，同 id 其他版本与库中行数正确', async () => {
    const repo = new PostgresTemplateRepository(pool);
    await repo.save(canonicalTemplate('team/del', 'v1.0.0', 'active'));
    await repo.save(canonicalTemplate('team/del', 'v1.1.0', 'draft'));
    await repo.save(canonicalTemplate('team/other', 'v1.0.0'));

    await repo.delete('team/del', 'v1.0.0');

    expect(await repo.get('team/del', 'v1.0.0')).toBeUndefined();
    expect((await repo.get('team/del', 'v1.1.0'))!.status).toBe('draft');
    const { rows } = await pool.query<{ c: number }>(
      'SELECT count(*)::int AS c FROM flow_template WHERE id = $1',
      ['team/del'],
    );
    expect(rows[0]!.c).toBe(1); // 只剩 v1.1.0 一行

    // 幂等：删除不存在的版本不抛错、不影响其他行
    await expect(repo.delete('team/del', 'v9.9.9')).resolves.toBeUndefined();
    expect((await repo.get('team/other', 'v1.0.0'))!.id).toBe('team/other');
  });
});
