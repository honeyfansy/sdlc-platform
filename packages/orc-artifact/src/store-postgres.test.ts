/**
 * ArtifactStoreImpl + PostgresArtifactMetadataStore 集成测试（真实 Postgres）。
 *
 * 验证 DB 接线第二步的 Store 语义不因元数据持久化而改变：
 *   - put→head 幂等（同内容不重写、版本不递增）
 *   - 内容变化 → 版本递增 + checksum 更新 + uri 版本化重写（不可变版本化）
 *   - 血缘/生产者经 Postgres 往返保留
 *   - 持久化验证：put 后新实例（新 Pool + 新内容后端）head 仍读到 —— 元数据重启不丢
 *   - delete 移除元数据行（head exists:false）且幂等
 *
 * 内容仍走 StorageBackend（InMemoryStorage 本测内仅作内容面，验证元数据/内容分离）。
 * 连接：env TEST_DATABASE_URL 优先，缺省本地开发库。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import type { ArtifactRef } from '@dlc/contracts';
import { sha256 } from './checksum.js';
import {
  ensureArtifactMetaSchema,
  PostgresArtifactMetadataStore,
} from './postgres-artifact-metadata.js';
import { InMemoryStorage } from './storage.js';
import { ArtifactStoreImpl } from './store.js';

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
    checksum: '',
    producedBy: 'agent-A',
    metaHeader: {
      type: 'req-doc',
      stage: 'requirements',
      generated_at: '2026-01-01T00:00:00Z',
      contractVersion: 'v1',
      based_on: { upstream: 'req@v1' },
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

describe('ArtifactStoreImpl（Postgres 元数据）', () => {
  it('put→head：exists/checksum/version 正确（元数据落 Postgres，非进程内 Map）', async () => {
    const store = new ArtifactStoreImpl(
      new InMemoryStorage(),
      new PostgresArtifactMetadataStore(pool),
    );
    const ref = await store.put({ ref: makeRef(), content: '内容 v1' });

    const head = await store.head(makeRef());
    expect(head).toEqual({ exists: true, checksum: ref.checksum, version: 'v1' });
    expect(head.checksum).toBe(sha256('内容 v1'));
  });

  it('幂等：同 artifactId 同内容不重写（版本不递增、ref 完全一致）', async () => {
    const store = new ArtifactStoreImpl(
      new InMemoryStorage(),
      new PostgresArtifactMetadataStore(pool),
    );
    const ref1 = await store.put({ ref: makeRef(), content: '内容 v1' });
    const ref2 = await store.put({ ref: makeRef(), content: '内容 v1' });
    expect(ref2).toEqual(ref1);
    expect(ref2.version).toBe('v1');
  });

  it('内容变化 → 版本递增 + checksum 更新 + uri 版本化重写；血缘/生产者经 Postgres 保留', async () => {
    const store = new ArtifactStoreImpl(
      new InMemoryStorage(),
      new PostgresArtifactMetadataStore(pool),
    );
    await store.put({ ref: makeRef(), content: 'a' });
    const ref2 = await store.put({
      ref: makeRef({ producedBy: undefined }), // 未提供 → 沿用已存生产者
      content: 'b',
    });
    expect(ref2.version).toBe('v2');
    expect(ref2.checksum).toBe(sha256('b'));
    expect(ref2.uri).toBe('artifacts/proj/req_rev@v2.md');
    expect(ref2.producedBy).toBe('agent-A'); // 经 Postgres 读回的 stored 血缘
    expect(ref2.metaHeader.based_on).toEqual({ upstream: 'req@v1' });

    // 旧版本内容仍可解析（不可变版本化；内容面在 InMemoryStorage）
    const old = await store.resolve(makeRef({ uri: 'artifacts/proj/req_rev@v1.md', checksum: '' }));
    expect(old.content).toBe('a');
  });

  it('持久化验证：put 后新实例（新 Pool + 新内容后端）head 仍读到 —— 元数据重启不丢', async () => {
    const store1 = new ArtifactStoreImpl(
      new InMemoryStorage(),
      new PostgresArtifactMetadataStore(pool),
    );
    const ref = await store1.put({ ref: makeRef(), content: 'a' });

    // 全新独立 Pool 构造的全新元数据仓储 + 全新内容后端：不共享任何内存状态
    const pool2 = new pg.Pool({ connectionString: TEST_DATABASE_URL });
    try {
      const store2 = new ArtifactStoreImpl(
        new InMemoryStorage(),
        new PostgresArtifactMetadataStore(pool2),
      );
      const head = await store2.head(makeRef());
      expect(head).toEqual({ exists: true, checksum: ref.checksum, version: 'v1' });
    } finally {
      await pool2.end();
    }
  });

  it('持久化后版本链延续：新实例 put 不同内容 → 从已存 v1 递增到 v2', async () => {
    const store1 = new ArtifactStoreImpl(
      new InMemoryStorage(),
      new PostgresArtifactMetadataStore(pool),
    );
    await store1.put({ ref: makeRef(), content: 'a' });

    // 新实例（重启模拟）写入不同内容 → 基于库中 v1 递增为 v2
    const store2 = new ArtifactStoreImpl(
      new InMemoryStorage(),
      new PostgresArtifactMetadataStore(pool),
    );
    const ref2 = await store2.put({ ref: makeRef(), content: 'b' });
    expect(ref2.version).toBe('v2');
    expect(ref2.checksum).toBe(sha256('b'));
    expect(await store2.head(makeRef())).toEqual({
      exists: true,
      checksum: ref2.checksum,
      version: 'v2',
    });
  });

  it('delete：移除 Postgres 元数据行与内容键；重复 delete 幂等', async () => {
    const store = new ArtifactStoreImpl(
      new InMemoryStorage(),
      new PostgresArtifactMetadataStore(pool),
    );
    await store.put({ ref: makeRef(), content: 'a' });
    await store.delete(makeRef());
    expect(await store.head(makeRef())).toEqual({ exists: false });
    await expect(store.delete(makeRef())).resolves.toBeUndefined(); // 幂等

    const { rows } = await pool.query<{ c: number }>(
      'SELECT count(*)::int AS c FROM artifact_meta WHERE artifact_id = $1',
      ['req_rev'],
    );
    expect(rows[0]!.c).toBe(0); // 行已删
  });
});
