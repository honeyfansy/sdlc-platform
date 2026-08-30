/**
 * PostgresArtifactMetadataStore 集成测试（真实 Postgres，验证 ArtifactRef 元数据真落库、重启不丢）。
 *
 * 连接：env TEST_DATABASE_URL 优先，缺省本地开发库（dlc/dlc-dev-password@127.0.0.1:5432/dlc）。
 * 隔离：beforeAll 幂等建表（ensureArtifactMetaSchema），beforeEach 清空表，每测独立。
 * 重点覆盖：set→get 往返、UPSERT 幂等覆盖（行数不增）、meta_header JSONB 往返、produced_by 可空、
 * 跨实例（新 Pool）持久化可读、构造注入（连接串/配置对象/注入 Pool/无参 env 兜底）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import type { ArtifactRef } from '@dlc/contracts';
import {
  ensureArtifactMetaSchema,
  PostgresArtifactMetadataStore,
} from '../src/postgres-artifact-metadata.js';

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc_test';

let pool: pg.Pool;

function makeRef(overrides: Partial<ArtifactRef> = {}): ArtifactRef {
  return {
    artifactId: 'req_rev',
    type: 'req-doc',
    stage: 'requirements',
    version: 'v1',
    uri: 'artifacts/proj/req_rev@v1.md',
    checksum: 'abc123',
    producedBy: 'agent-A',
    metaHeader: {
      type: 'req-doc',
      stage: 'requirements',
      generated_at: '2026-01-01T00:00:00Z',
      contractVersion: 'v1',
      based_on: { upstream: 'req@v1', arch_rev: 'arch@v1' },
    },
    ...overrides,
  };
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  await ensureArtifactMetaSchema(pool);
});

beforeEach(async () => {
  await pool.query('DELETE FROM artifact_meta');
});

afterAll(async () => {
  await pool.end();
});

describe('PostgresArtifactMetadataStore（真实 Postgres 集成）', () => {
  it('set→get 往返一致（meta_header JSONB 深层相等，标量列/血缘/生产者保留）', async () => {
    const store = new PostgresArtifactMetadataStore(pool);
    const ref = makeRef();
    await store.set('req_rev', ref);

    const got = await store.get('req_rev');
    expect(got).toBeDefined();
    expect(got).toEqual(ref); // 全部字段往返一致（含 metaHeader.based_on 嵌套）
    expect(got!.checksum).toBe('abc123');
    expect(got!.producedBy).toBe('agent-A');
    expect(got!.metaHeader.based_on).toEqual({ upstream: 'req@v1', arch_rev: 'arch@v1' });
  });

  it('同 artifactId 覆盖保存（UPSERT：不新增行，字段全量覆盖）', async () => {
    const store = new PostgresArtifactMetadataStore(pool);
    await store.set('req_rev', makeRef());
    await store.set('req_rev', makeRef({ version: 'v2', checksum: 'def456', uri: 'artifacts/proj/req_rev@v2.md' }));

    const got = await store.get('req_rev');
    expect(got!.version).toBe('v2');
    expect(got!.checksum).toBe('def456');
    expect(got!.uri).toBe('artifacts/proj/req_rev@v2.md');

    const { rows } = await pool.query<{ c: number }>(
      'SELECT count(*)::int AS c FROM artifact_meta WHERE artifact_id = $1',
      ['req_rev'],
    );
    expect(rows[0]!.c).toBe(1); // 仍是同一行
  });

  it('produced_by 可空：undefined → 读回省略该字段（与 ArtifactRef.producedBy? 一致）', async () => {
    const store = new PostgresArtifactMetadataStore(pool);
    await store.set('no_producer', makeRef({ producedBy: undefined }));

    const got = await store.get('no_producer');
    expect(got).toBeDefined();
    expect('producedBy' in got!).toBe(false);
    expect(got!.producedBy).toBeUndefined();
  });

  it('get 不存在返回 undefined；delete 幂等', async () => {
    const store = new PostgresArtifactMetadataStore(pool);
    expect(await store.get('unknown')).toBeUndefined();
    await store.set('to_delete', makeRef({ artifactId: 'to_delete' }));
    await store.delete('to_delete');
    expect(await store.get('to_delete')).toBeUndefined();
    await expect(store.delete('to_delete')).resolves.toBeUndefined(); // 幂等删除
  });

  it('复杂 meta_header（嵌套 based_on）JSONB 往返一致', async () => {
    const store = new PostgresArtifactMetadataStore(pool);
    const ref = makeRef({
      metaHeader: {
        type: 'arch-doc',
        stage: 'architecture',
        generated_at: '2026-03-01T08:30:00Z',
        contractVersion: 'v1.2.0',
        based_on: { req: 'req@v3', risk: 'risk-reg@v2', decision: 'adr@v1' },
      },
    });
    await store.set('arch_doc', ref);

    const got = await store.get('arch_doc');
    expect(got!.metaHeader).toEqual(ref.metaHeader);
    expect(got!.metaHeader.based_on).toEqual({ req: 'req@v3', risk: 'risk-reg@v2', decision: 'adr@v1' });
  });

  it('持久化验证：set 后新实例（新 Pool）可读到 —— 真落库，非内存', async () => {
    const store1 = new PostgresArtifactMetadataStore(pool);
    const ref = makeRef({ artifactId: 'persisted', version: 'v3', checksum: 'feedbeef' });
    await store1.set('persisted', ref);

    // 全新独立 Pool（另一个连接池）构造的新实例，不共享任何内存状态
    const pool2 = new pg.Pool({ connectionString: TEST_DATABASE_URL });
    try {
      const store2 = new PostgresArtifactMetadataStore(pool2);
      const got = await store2.get('persisted');
      expect(got).toEqual(ref);

      // 直接查库佐证：行确实存在且完整
      const { rows } = await pool.query<{ c: number }>(
        'SELECT count(*)::int AS c FROM artifact_meta WHERE artifact_id = $1',
        ['persisted'],
      );
      expect(rows[0]!.c).toBe(1);
    } finally {
      await pool2.end();
    }
  });

  it('构造注入：连接串 / 配置对象 / 注入 Pool 均可工作；close() 只释放自建 Pool', async () => {
    const ref = makeRef();

    // 连接串自建
    const storeStr = new PostgresArtifactMetadataStore(TEST_DATABASE_URL);
    await storeStr.set('via_str', ref);
    await storeStr.close();

    // 配置对象自建（显式 connectionString）
    const storeCfg = new PostgresArtifactMetadataStore({ connectionString: TEST_DATABASE_URL });
    expect((await storeCfg.get('via_str'))!.artifactId).toBe('via_str');
    await storeCfg.close();

    // 注入 Pool：close() 不应关闭注入的 Pool（组合根生命周期）
    const storeInj = new PostgresArtifactMetadataStore(pool);
    await storeInj.set('via_inj', ref);
    await storeInj.close();
    expect((await storeInj.get('via_inj'))!.artifactId).toBe('via_inj');
    // 全局 pool 仍可用（close 未误关）
    await pool.query('SELECT 1');
  });

  it('无参构造：DATABASE_URL env 兜底（缺省走默认连接串）', async () => {
    const prev = process.env.DATABASE_URL;
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    try {
      const store = new PostgresArtifactMetadataStore();
      await store.set('via_env', makeRef());
      expect((await store.get('via_env'))!.version).toBe('v1');
      await store.close();
    } finally {
      if (prev === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = prev;
      }
    }
  });
});
