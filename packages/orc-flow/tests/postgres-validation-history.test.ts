/**
 * PostgresValidationHistory 集成测试（真实 Postgres，验证校验历史真落库、重启不丢）。
 *
 * 连接：env TEST_DATABASE_URL 优先，缺省本地开发测试库（dlc/dlc-dev-password@127.0.0.1:5432/dlc_test）。
 * 隔离：beforeAll 幂等建表（ensureValidationHistorySchema），beforeEach 只清本文件前缀
 * （pvh-%，避免与其他文件并行 worker 互删数据）。
 * 重点覆盖：append→get 往返（含 violations 数组/可选 artifactVersion）、listByProject /
 * listByStage 新→旧（timestamp DESC + 同时间戳写入序倒序）、跨实例（新 Pool）持久化可读、
 * 同 id 幂等覆盖（ON CONFLICT，与 InMemory Map.set 语义一致）、构造注入（连接串/配置对象/
 * 注入 Pool/无参 env 兜底）、建表幂等。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  ensureValidationHistorySchema,
  PostgresValidationHistory,
} from '../src/postgres-validation-history.js';
import type { ValidationRecord } from '../src/validation-history.js';

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc_test';

let pool: pg.Pool;

/** 确定性校验记录（projectId 前缀 pvh-，便于 beforeEach 清理）。 */
function rec(partial: Partial<ValidationRecord> & { id: string }): ValidationRecord {
  return {
    projectId: 'pvh-001',
    stageId: 'requirement',
    traceId: 'a'.repeat(32),
    outcome: 'pass',
    violations: [],
    decidedBy: 'l1',
    timestamp: '2026-01-01T00:00:00.000Z',
    ...partial,
  };
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  await ensureValidationHistorySchema(pool);
});

beforeEach(async () => {
  await pool.query(`DELETE FROM validation_record WHERE project_id LIKE 'pvh-%'`);
});

afterAll(async () => {
  await pool.end();
});

describe('PostgresValidationHistory（真实 Postgres 集成）', () => {
  it('append→get 往返一致（violations 数组 / artifactVersion / outcome / decidedBy 全字段保留）', async () => {
    const history = new PostgresValidationHistory(pool);
    const record = rec({
      id: 'pvh-r1',
      outcome: 'block',
      violations: ['L1: 缺少 metaHeader', 'L2: 覆盖率不足'],
      decidedBy: 'l2',
      timestamp: '2026-01-01T00:00:01.000Z',
      artifactVersion: 'v3',
    });
    await history.append(record);

    const got = await history.get('pvh-r1');
    expect(got).toEqual(record);
    expect(got!.violations).toEqual(['L1: 缺少 metaHeader', 'L2: 覆盖率不足']);
    expect(got!.artifactVersion).toBe('v3');
    // 不存在 → undefined
    expect(await history.get('pvh-nope')).toBeUndefined();
  });

  it('append 不传 artifactVersion → 返回缺省（undefined，非空串）', async () => {
    const history = new PostgresValidationHistory(pool);
    await history.append(rec({ id: 'pvh-no-ver' }));
    const got = await history.get('pvh-no-ver');
    expect(got!.artifactVersion).toBeUndefined();
    expect('artifactVersion' in got!).toBe(false);
  });

  it('listByProject / listByStage：新→旧（timestamp DESC），同时间戳按写入序倒序', async () => {
    const history = new PostgresValidationHistory(pool);
    await history.append(
      rec({ id: 'pvh-r1', outcome: 'block', timestamp: '2026-01-01T00:00:01.000Z' }),
    );
    await history.append(
      rec({ id: 'pvh-r2', outcome: 'pass', timestamp: '2026-01-01T00:00:02.000Z' }),
    );
    // 同时间戳：r4 比 r3 后写入 → r4 在前（新→旧）
    await history.append(rec({ id: 'pvh-r3', timestamp: '2026-01-01T00:00:03.000Z' }));
    await history.append(rec({ id: 'pvh-r4', timestamp: '2026-01-01T00:00:03.000Z' }));
    await history.append(
      rec({ id: 'pvh-other', projectId: 'pvh-other', timestamp: '2026-01-01T00:00:04.000Z' }),
    );

    const byProject = await history.listByProject('pvh-001');
    expect(byProject.map((r) => r.id)).toEqual(['pvh-r4', 'pvh-r3', 'pvh-r2', 'pvh-r1']);

    // listByStage：精确过滤 + 同样新→旧
    const byStage = await history.listByStage('pvh-001', 'requirement');
    expect(byStage.map((r) => r.id)).toEqual(['pvh-r4', 'pvh-r3', 'pvh-r2', 'pvh-r1']);
    expect(await history.listByStage('pvh-001', 'architecture')).toEqual([]);
    expect(await history.listByProject('pvh-other')).toHaveLength(1);
  });

  it('同 id 幂等覆盖（ON CONFLICT）：不新增行，内容为最后一次写入（与 InMemory Map.set 一致）', async () => {
    const history = new PostgresValidationHistory(pool);
    await history.append(rec({ id: 'pvh-dup', outcome: 'pass', timestamp: '2026-01-01T00:00:01.000Z' }));
    await history.append(rec({ id: 'pvh-dup', outcome: 'block', violations: ['v2'], timestamp: '2026-01-01T00:00:02.000Z' }));

    const { rows } = await pool.query<{ c: number }>(
      'SELECT count(*)::int AS c FROM validation_record WHERE id = $1',
      ['pvh-dup'],
    );
    expect(rows[0]!.c).toBe(1); // 仍是同一行
    const got = await history.get('pvh-dup');
    expect(got!.outcome).toBe('block');
    expect(got!.violations).toEqual(['v2']);
  });

  it('持久化验证：append 后新实例（新 Pool）get/list 读到 —— 真落库，非内存', async () => {
    const history1 = new PostgresValidationHistory(pool);
    await history1.append(
      rec({ id: 'pvh-persisted', outcome: 'flag', violations: ['L3 风险标记'], decidedBy: 'l3' }),
    );

    // 全新独立 Pool（另一个连接池）构造的新实例，不共享任何内存状态
    const pool2 = new pg.Pool({ connectionString: TEST_DATABASE_URL });
    try {
      const history2 = new PostgresValidationHistory(pool2);
      const got = await history2.get('pvh-persisted');
      expect(got!.outcome).toBe('flag');
      expect(got!.violations).toEqual(['L3 风险标记']);

      // 直接查库佐证：行确实存在且完整
      const { rows } = await pool.query<{ c: number }>(
        'SELECT count(*)::int AS c FROM validation_record WHERE id = $1',
        ['pvh-persisted'],
      );
      expect(rows[0]!.c).toBe(1);
    } finally {
      await pool2.end();
    }
  });

  it('构造注入：连接串 / 配置对象 / 注入 Pool 均可工作；close() 只释放自建 Pool', async () => {
    // 连接串自建
    const storeStr = new PostgresValidationHistory(TEST_DATABASE_URL);
    await storeStr.append(rec({ id: 'pvh-inj-str' }));
    expect((await storeStr.get('pvh-inj-str'))!.projectId).toBe('pvh-001');
    await storeStr.close();

    // 配置对象自建（显式 connectionString）
    const storeCfg = new PostgresValidationHistory({ connectionString: TEST_DATABASE_URL });
    await storeCfg.append(rec({ id: 'pvh-inj-cfg' }));
    expect((await storeCfg.get('pvh-inj-cfg'))!.id).toBe('pvh-inj-cfg');
    await storeCfg.close();

    // 注入 Pool：close() 不应关闭注入的 Pool（组合根生命周期）
    const storeInj = new PostgresValidationHistory(pool);
    await storeInj.append(rec({ id: 'pvh-inj-pool' }));
    await storeInj.close();
    expect((await storeInj.get('pvh-inj-pool'))!.id).toBe('pvh-inj-pool');
    // 全局 pool 仍可用（close 未误关）
    await pool.query('SELECT 1');
  });

  it('无参构造：DATABASE_URL env 兜底（缺省走默认连接串）', async () => {
    const prev = process.env.DATABASE_URL;
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    try {
      const store = new PostgresValidationHistory();
      await store.append(rec({ id: 'pvh-env' }));
      expect((await store.get('pvh-env'))!.decidedBy).toBe('l1');
      await store.close();
    } finally {
      if (prev === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = prev;
      }
    }
  });

  it('ensureValidationHistorySchema 幂等：重复建表不报错（DDL 真源可重复执行）', async () => {
    await expect(ensureValidationHistorySchema(pool)).resolves.toBeUndefined();
    await expect(ensureValidationHistorySchema(pool)).resolves.toBeUndefined();
    // 表仍在且可用
    const history = new PostgresValidationHistory(pool);
    await history.append(rec({ id: 'pvh-idem' }));
    expect((await history.get('pvh-idem'))!.id).toBe('pvh-idem');
  });
});
