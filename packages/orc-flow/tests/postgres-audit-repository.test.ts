/**
 * PostgresAuditRepository 集成测试（真实 Postgres，验证审计链真落库、append-only、重启不丢）。
 *
 * 连接：env TEST_DATABASE_URL 优先，缺省本地开发库（dlc/dlc-dev-password@127.0.0.1:5432/dlc）。
 * 隔离：beforeAll 幂等建表（ensureAuditLogSchema），beforeEach 只清本文件前缀
 * （audit-%，避免与其他并行 worker 互删数据）。
 * 重点覆盖：append→list 往返、append 幂等（重复 append 两行，append-only 不覆盖）、
 * 持久化验证（append 后新 Pool 新实例 list 读到）、ORDER BY timestamp ASC（同毫秒 id 序稳定）、
 * projectId/stageId 过滤、构造注入（连接串/配置对象/注入 Pool/无参 env 兜底）、建表幂等。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import type { AuditRecord } from '../src/audit-repository.js';
import {
  ensureAuditLogSchema,
  PostgresAuditRepository,
} from '../src/postgres-audit-repository.js';

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc_test';

let pool: pg.Pool;

/** 构造一条审计记录（默认 approve，字段可覆写）。 */
function record(overrides: Partial<AuditRecord> = {}): AuditRecord {
  return {
    action: 'approve',
    actor: 'u1',
    projectId: 'audit-001',
    stageId: 'develop',
    requestId: 'req-001',
    decision: 'approve',
    reason: '产物确认通过',
    timestamp: '2026-01-01T00:00:01.000Z',
    ...overrides,
  };
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  await ensureAuditLogSchema(pool);
});

beforeEach(async () => {
  await pool.query(`DELETE FROM audit_log WHERE project_id LIKE 'audit-%'`);
});

afterAll(async () => {
  await pool.end();
});

describe('PostgresAuditRepository（真实 Postgres 集成，append-only）', () => {
  it('append→list 往返一致（字段齐全，timestamp timestamptz → ISO 字符串毫秒精度）', async () => {
    const repo = new PostgresAuditRepository(pool);
    const r = record();
    await repo.append(r);

    const got = await repo.list({ projectId: 'audit-001' });
    expect(got).toHaveLength(1);
    expect(got[0]).toEqual(r); // 全字段往返一致（含 requestId/decision/reason 可选字段）
  });

  it('append 幂等语义：重复 append 同一记录 → 两行（append-only，无 UPDATE/DELETE 覆盖）', async () => {
    const repo = new PostgresAuditRepository(pool);
    const r = record();
    await repo.append(r);
    await repo.append(r);

    const got = await repo.list({ projectId: 'audit-001' });
    expect(got).toHaveLength(2); // 两条独立审计事实，不覆盖
    expect(got[0]).toEqual(r);
    expect(got[1]).toEqual(r);

    const { rows } = await pool.query<{ c: number }>(
      'SELECT count(*)::int AS c FROM audit_log WHERE project_id = $1',
      ['audit-001'],
    );
    expect(rows[0]!.c).toBe(2);
  });

  it('持久化验证：append 后新 Pool 新实例 list 读到 —— 真落库，非内存', async () => {
    const repo1 = new PostgresAuditRepository(pool);
    const r = record({ projectId: 'audit-persist', requestId: 'req-persist' });
    await repo1.append(r);

    // 全新独立 Pool（另一个连接池）构造的新实例，不共享任何内存状态
    const pool2 = new pg.Pool({ connectionString: TEST_DATABASE_URL });
    try {
      const repo2 = new PostgresAuditRepository(pool2);
      const got = await repo2.list({ projectId: 'audit-persist' });
      expect(got).toHaveLength(1);
      expect(got[0]).toEqual(r);

      // 直接查库佐证：行确实存在且完整
      const { rows } = await pool.query<{ c: number }>(
        'SELECT count(*)::int AS c FROM audit_log WHERE project_id = $1',
        ['audit-persist'],
      );
      expect(rows[0]!.c).toBe(1);
    } finally {
      await pool2.end();
    }
  });

  it('list 按 timestamp 升序（ORDER BY timestamp ASC, id ASC：同毫秒按写入序稳定）', async () => {
    const repo = new PostgresAuditRepository(pool);
    // 乱序写入
    await repo.append(record({ projectId: 'audit-ord', stageId: 'develop', timestamp: '2026-01-01T00:00:03.000Z' }));
    await repo.append(record({ projectId: 'audit-ord', stageId: 'requirement', timestamp: '2026-01-01T00:00:01.000Z' }));
    await repo.append(record({ projectId: 'audit-ord', stageId: 'architecture', timestamp: '2026-01-01T00:00:02.000Z' }));
    // 同毫秒两条：靠 id ASC 稳定（写入序）
    await repo.append(record({ projectId: 'audit-ord', stageId: 'develop', timestamp: '2026-01-01T00:00:04.000Z', requestId: 'tie-1' }));
    await repo.append(record({ projectId: 'audit-ord', stageId: 'develop', timestamp: '2026-01-01T00:00:04.000Z', requestId: 'tie-2' }));

    const got = await repo.list({ projectId: 'audit-ord' });
    expect(got.map((r) => r.stageId)).toEqual(['requirement', 'architecture', 'develop', 'develop', 'develop']);
    expect(got.slice(3).map((r) => r.requestId)).toEqual(['tie-1', 'tie-2']); // 同毫秒按写入序
  });

  it('projectId / stageId 组合过滤精确命中', async () => {
    const repo = new PostgresAuditRepository(pool);
    await repo.append(record({ projectId: 'audit-f1', stageId: 'develop', requestId: 'r1' }));
    await repo.append(record({ projectId: 'audit-f1', stageId: 'requirement', requestId: 'r2' }));
    await repo.append(record({ projectId: 'audit-f2', stageId: 'develop', requestId: 'r3' }));

    expect((await repo.list({ projectId: 'audit-f1' })).length).toBe(2);
    expect((await repo.list({ projectId: 'audit-f2' })).length).toBe(1);
    const devOfF1 = await repo.list({ projectId: 'audit-f1', stageId: 'develop' });
    expect(devOfF1).toHaveLength(1);
    expect(devOfF1[0]?.requestId).toBe('r1');
  });

  it('构造注入：连接串 / 配置对象 / 注入 Pool 均可工作；close() 只释放自建 Pool', async () => {
    const r = record({ projectId: 'audit-inj' });

    // 连接串自建
    const repoStr = new PostgresAuditRepository(TEST_DATABASE_URL);
    await repoStr.append(r);
    await repoStr.close();

    // 配置对象自建（显式 connectionString）
    const repoCfg = new PostgresAuditRepository({ connectionString: TEST_DATABASE_URL });
    expect((await repoCfg.list({ projectId: 'audit-inj' })).length).toBe(1);
    await repoCfg.close();

    // 注入 Pool：close() 不应关闭注入的 Pool（组合根生命周期）
    const repoInj = new PostgresAuditRepository(pool);
    await repoInj.append(record({ projectId: 'audit-inj2' }));
    await repoInj.close();
    expect((await repoInj.list({ projectId: 'audit-inj2' })).length).toBe(1);
    // 全局 pool 仍可用（close 未误关）
    await pool.query('SELECT 1');
  });

  it('无参构造：DATABASE_URL env 兜底（缺省走默认连接串）', async () => {
    const prev = process.env.DATABASE_URL;
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    try {
      const repo = new PostgresAuditRepository();
      await repo.append(record({ projectId: 'audit-env' }));
      expect((await repo.list({ projectId: 'audit-env' })).length).toBe(1);
      await repo.close();
    } finally {
      if (prev === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = prev;
      }
    }
  });

  it('ensureAuditLogSchema 幂等：重复建表/建索引不报错（DDL 真源可重复执行）', async () => {
    await expect(ensureAuditLogSchema(pool)).resolves.toBeUndefined();
    await expect(ensureAuditLogSchema(pool)).resolves.toBeUndefined();
    // 表仍在且可用
    const repo = new PostgresAuditRepository(pool);
    await repo.append(record({ projectId: 'audit-idem' }));
    expect((await repo.list({ projectId: 'audit-idem' })).length).toBe(1);
  });
});
