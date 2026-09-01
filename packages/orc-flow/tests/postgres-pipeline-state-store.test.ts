/**
 * PostgresPipelineStateStore 集成测试（真实 Postgres，验证 pipeline 状态快照真落库、重启不丢）。
 *
 * 连接：env TEST_DATABASE_URL 优先，缺省本地开发库（dlc/dlc-dev-password@127.0.0.1:5432/dlc）。
 * 隔离：beforeAll 幂等建表（ensureProjectSnapshotSchema），beforeEach 只清本文件前缀
 * （pgstore-%，避免与 flow-engine-persist.test.ts 并行 worker 互删数据）。
 * 重点覆盖：save→load 往返（pipeline JSONB 深层相等）、UPSERT 幂等覆盖（行数不增）、
 * list、load 不存在返回 undefined、跨实例（新 Pool）持久化可读、构造注入（连接串/配置对象/注入 Pool/无参 env 兜底）、
 * 建表幂等。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import type { PipelineJson } from '@dlc/contracts';
import {
  ensureProjectSnapshotSchema,
  PostgresPipelineStateStore,
} from '../src/postgres-pipeline-state-store.js';

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc_test';

let pool: pg.Pool;

/** 构造含嵌套结构（artifacts/gateReport/failure/basedOn/l3BlockStreak）的 PipelineJson 快照。 */
function makePipeline(projectId: string, overrides: { status?: 'needs-review' | 'done'; version?: string } = {}): PipelineJson {
  const status = overrides.status ?? 'done';
  const version = overrides.version ?? 'v1.0.0';
  return {
    projectId,
    templateRef: { id: 'dlc/default-flow', version },
    stages: {
      prepare: {
        status: 'done',
        mode: 'manual',
        artifacts: [
          {
            artifactId: 'prepare:primary',
            type: 'req-doc',
            stage: 'prepare',
            version: 'v1',
            uri: 'mock://prepare/v1',
            checksum: 'sha256:mock-prepare',
            producedBy: 'agent-A',
            metaHeader: {
              type: 'req-doc',
              stage: 'prepare',
              generated_at: '2026-01-01T00:00:00.000Z',
              contractVersion: 'v1',
              based_on: {},
            },
          },
        ],
        gateReport: { decision: 'pass', decidedBy: 'l1', l1: { passed: true, errors: [] } },
        basedOn: { upstream: 'start' },
        l3BlockStreak: 0,
        updatedAt: '2026-01-01T00:00:01.000Z',
      },
      develop: {
        status,
        mode: 'ai',
        artifacts: [],
        ...(status === 'needs-review'
          ? { failure: { code: 'REQUEST_CHANGES', reason: '待人工确认', retryable: true, attempts: 1 } }
          : {}),
        prevStatus: status === 'needs-review' ? 'in-progress' : undefined,
        basedOn: { req: 'req@v1' },
        l3BlockStreak: 2,
        updatedAt: '2026-01-01T00:00:02.000Z',
      },
    },
  };
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  await ensureProjectSnapshotSchema(pool);
});

beforeEach(async () => {
  await pool.query(`DELETE FROM project_snapshot WHERE project_id LIKE 'pgstore-%'`);
});

afterAll(async () => {
  await pool.end();
});

describe('PostgresPipelineStateStore（真实 Postgres 集成）', () => {
  it('save→load 往返一致（pipeline JSONB 深层相等，模板标量列/嵌套产物/血缘保留）', async () => {
    const store = new PostgresPipelineStateStore(pool);
    const pipeline = makePipeline('pgstore-roundtrip', { status: 'needs-review' });
    await store.save('pgstore-roundtrip', pipeline);

    const got = await store.load('pgstore-roundtrip');
    expect(got).toBeDefined();
    expect(got).toEqual(pipeline); // 整个 PipelineJson 往返一致
    expect(got!.templateRef).toEqual({ id: 'dlc/default-flow', version: 'v1.0.0' });
    expect(got!.stages.prepare?.gateReport).toEqual({
      decision: 'pass',
      decidedBy: 'l1',
      l1: { passed: true, errors: [] },
    });
    expect(got!.stages.develop?.failure?.attempts).toBe(1);
    expect(got!.stages.develop?.l3BlockStreak).toBe(2);
    expect(got!.stages.prepare?.artifacts[0]?.producedBy).toBe('agent-A');
  });

  it('同 projectId 覆盖保存（UPSERT：不新增行，pipeline 整个 JSONB 覆盖，templateRef 列同步覆盖）', async () => {
    const store = new PostgresPipelineStateStore(pool);
    await store.save('pgstore-upsert', makePipeline('pgstore-upsert', { status: 'needs-review' }));
    await store.save('pgstore-upsert', makePipeline('pgstore-upsert', { status: 'done', version: 'v2.0.0' }));

    const got = await store.load('pgstore-upsert');
    expect(got!.stages.develop?.status).toBe('done');
    expect(got!.templateRef.version).toBe('v2.0.0');

    const { rows } = await pool.query<{ c: number }>(
      'SELECT count(*)::int AS c FROM project_snapshot WHERE project_id = $1',
      ['pgstore-upsert'],
    );
    expect(rows[0]!.c).toBe(1); // 仍是同一行
  });

  it('list 返回全部 project_id；load 不存在返回 undefined', async () => {
    const store = new PostgresPipelineStateStore(pool);
    expect(await store.load('pgstore-unknown')).toBeUndefined();

    await store.save('pgstore-a', makePipeline('pgstore-a'));
    await store.save('pgstore-b', makePipeline('pgstore-b'));
    // list 是全表投影：只断言本文件前缀的行（flow-engine-persist.test.ts 并行 worker 可能同时写入 engine-% 行）
    const mine = (await store.list()).filter((id) => id.startsWith('pgstore-'));
    expect(mine).toHaveLength(2);
    expect(mine).toEqual(expect.arrayContaining(['pgstore-a', 'pgstore-b']));
  });

  it('持久化验证：save 后新实例（新 Pool）load 读到 —— 真落库，非内存', async () => {
    const store1 = new PostgresPipelineStateStore(pool);
    const pipeline = makePipeline('pgstore-persisted', { status: 'needs-review' });
    await store1.save('pgstore-persisted', pipeline);

    // 全新独立 Pool（另一个连接池）构造的新实例，不共享任何内存状态
    const pool2 = new pg.Pool({ connectionString: TEST_DATABASE_URL });
    try {
      const store2 = new PostgresPipelineStateStore(pool2);
      const got = await store2.load('pgstore-persisted');
      expect(got).toEqual(pipeline);

      // 直接查库佐证：行确实存在且完整
      const { rows } = await pool.query<{ c: number }>(
        'SELECT count(*)::int AS c FROM project_snapshot WHERE project_id = $1',
        ['pgstore-persisted'],
      );
      expect(rows[0]!.c).toBe(1);
    } finally {
      await pool2.end();
    }
  });

  it('构造注入：连接串 / 配置对象 / 注入 Pool 均可工作；close() 只释放自建 Pool', async () => {
    const pipeline = makePipeline('pgstore-inj');

    // 连接串自建
    const storeStr = new PostgresPipelineStateStore(TEST_DATABASE_URL);
    await storeStr.save('pgstore-inj', pipeline);
    await storeStr.close();

    // 配置对象自建（显式 connectionString）
    const storeCfg = new PostgresPipelineStateStore({ connectionString: TEST_DATABASE_URL });
    expect((await storeCfg.load('pgstore-inj'))!.projectId).toBe('pgstore-inj');
    await storeCfg.close();

    // 注入 Pool：close() 不应关闭注入的 Pool（组合根生命周期）
    const storeInj = new PostgresPipelineStateStore(pool);
    await storeInj.save('pgstore-inj2', makePipeline('pgstore-inj2'));
    await storeInj.close();
    expect((await storeInj.load('pgstore-inj2'))!.projectId).toBe('pgstore-inj2');
    // 全局 pool 仍可用（close 未误关）
    await pool.query('SELECT 1');
  });

  it('无参构造：DATABASE_URL env 兜底（缺省走默认连接串）', async () => {
    const prev = process.env.DATABASE_URL;
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    try {
      const store = new PostgresPipelineStateStore();
      await store.save('pgstore-env', makePipeline('pgstore-env'));
      expect((await store.load('pgstore-env'))!.stages.develop?.status).toBe('done');
      await store.close();
    } finally {
      if (prev === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = prev;
      }
    }
  });

  it('ensureProjectSnapshotSchema 幂等：重复建表不报错（DDL 真源可重复执行）', async () => {
    await expect(ensureProjectSnapshotSchema(pool)).resolves.toBeUndefined();
    await expect(ensureProjectSnapshotSchema(pool)).resolves.toBeUndefined();
    // 表仍在且可用
    const store = new PostgresPipelineStateStore(pool);
    await store.save('pgstore-idem', makePipeline('pgstore-idem'));
    expect((await store.load('pgstore-idem'))!.projectId).toBe('pgstore-idem');
  });
});
