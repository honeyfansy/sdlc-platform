/**
 * PostgresQualityArchive 集成测试（真实 Postgres，验证"质量档案真落库、重启不丢"）。
 *
 * 连接：env TEST_DATABASE_URL 优先，缺省本地开发测试库（dlc/dlc-dev-password@127.0.0.1:5432/dlc_test）。
 * 隔离：beforeAll 幂等建表（ensureQualitySchema），beforeEach 清空两表，每测独立。
 * 重点覆盖：recordArtifactQuality 落库 + 旁路不抛、summarizeSince 窗口聚合、学习闭环
 * （evaluateRequirement/listEvaluations/listHighPriority/submitOptimization + 决策日志回溯）、
 * 与 InMemory 结果一致性、跨实例（新 Pool）持久化可读、构造注入三种形态 + close() 语义。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import type { ArtifactQualityEntry } from '@dlc/contracts-internal';
import { InMemoryQualityArchive, type LearningKnowledgeWriter } from './index.js';
import { ensureQualitySchema, PostgresQualityArchive } from './postgres-quality-archive.js';

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc_test';

let pool: pg.Pool;

function makeEntry(over: Partial<ArtifactQualityEntry>): ArtifactQualityEntry {
  return {
    projectId: 'req-1',
    stageId: 'requirements',
    artifactId: 'artifact-1',
    traceId: 'trace-1',
    outcome: 'done',
    timestamp: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

async function record(archive: PostgresQualityArchive, entries: ArtifactQualityEntry[]): Promise<void> {
  for (const e of entries) await archive.recordArtifactQuality(e);
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  await ensureQualitySchema(pool);
});

beforeEach(async () => {
  await pool.query('DELETE FROM quality_entry');
  await pool.query('DELETE FROM quality_optimization_decision');
});

afterAll(async () => {
  await pool.end();
});

describe('recordArtifactQuality（append-only 落库 + 旁路）', () => {
  it('记录落库：行存在且字段完整（可空字段缺省为 NULL）', async () => {
    const archive = new PostgresQualityArchive(pool);
    await record(archive, [
      makeEntry({ projectId: 'req-1', stageId: 'testing', outcome: 'failed', bhsScore: 40, failureCode: 'EXEC_FAILED', artifactId: 'a1' }),
      makeEntry({ projectId: 'req-1', stageId: 'testing', outcome: 'done', bhsScore: 90, artifactId: 'a2' }),
    ]);

    const { rows } = await pool.query<{ outcome: string; bhs_score: number | null; failure_code: string | null }>(
      `SELECT outcome, bhs_score, failure_code FROM quality_entry WHERE project_id = $1 ORDER BY artifact_id`,
      ['req-1'],
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ outcome: 'failed', bhs_score: 40, failure_code: 'EXEC_FAILED' });
    expect(rows[1]).toEqual({ outcome: 'done', bhs_score: 90, failure_code: null });
  });

  it('旁路：写入失败只记日志不抛（append-only 观测旁路）', async () => {
    const archive = new PostgresQualityArchive(pool);
    await pool.query('DROP TABLE quality_entry');
    try {
      await expect(
        archive.recordArtifactQuality(makeEntry({ artifactId: 'a1' })),
      ).resolves.toBeUndefined();
    } finally {
      await ensureQualitySchema(pool); // 幂等恢复表，保证后续用例隔离
    }
  });
});

describe('summarizeSince（双周汇总：窗口聚合 + suggestions）', () => {
  it('与 InMemory 同语义：窗口内聚合 done/blocked/failed + avgBhs + suggestions', async () => {
    const pgArchive = new PostgresQualityArchive(pool);
    const memArchive = new InMemoryQualityArchive();
    const entries = [
      makeEntry({ stageId: 'requirements', outcome: 'done', bhsScore: 90, timestamp: '2026-01-02T00:00:00.000Z', artifactId: 'a1' }),
      makeEntry({ stageId: 'requirements', outcome: 'failed', bhsScore: 50, timestamp: '2026-01-02T00:00:00.000Z', artifactId: 'a2' }),
      makeEntry({ stageId: 'requirements', outcome: 'done', bhsScore: 100, timestamp: '2025-01-01T00:00:00.000Z', artifactId: 'a3' }), // 窗口外
    ];
    await record(pgArchive, entries);
    await memArchive.recordArtifactQuality(entries[0]!);
    await memArchive.recordArtifactQuality(entries[1]!);
    await memArchive.recordArtifactQuality(entries[2]!);

    const since = '2026-01-01T00:00:00.000Z';
    const pgSummary = await pgArchive.summarizeSince(since);
    const memSummary = await memArchive.summarizeSince(since);

    expect(pgSummary.totalSamples).toBe(2);
    expect(pgSummary.byStage.requirements).toEqual({ done: 1, blocked: 0, failed: 1, avgBhs: 70 });
    expect(pgSummary.avgBhs).toBe(70);
    expect(pgSummary.suggestions).toContain('阶段 requirements 失败率高，建议检查门禁/执行体');
    expect(pgSummary).toEqual(memSummary); // 与 InMemory 逐位一致
  });

  it('空窗口：byStage 空、totalSamples 0、无 avgBhs、无建议', async () => {
    const archive = new PostgresQualityArchive(pool);
    const summary = await archive.summarizeSince('2026-01-01T00:00:00.000Z');
    expect(summary.byStage).toEqual({});
    expect(summary.totalSamples).toBe(0);
    expect(summary.avgBhs).toBeUndefined();
    expect(summary.suggestions).toEqual([]);
  });
});

describe('学习闭环（evaluateRequirement / listEvaluations / listHighPriority）', () => {
  it('与 InMemory 结果逐位一致：按需求聚合 + 需求间隔离 + 优先级', async () => {
    const pgArchive = new PostgresQualityArchive(pool);
    const memArchive = new InMemoryQualityArchive();
    const entries = [
      makeEntry({ projectId: 'req-1', stageId: 'requirements', outcome: 'done', bhsScore: 90, artifactId: 'a1' }),
      makeEntry({ projectId: 'req-1', stageId: 'requirements', outcome: 'done', bhsScore: 80, artifactId: 'a2' }),
      makeEntry({ projectId: 'req-1', stageId: 'testing', outcome: 'failed', bhsScore: 50, failureCode: 'EXEC_FAILED', artifactId: 'a3' }),
      makeEntry({ projectId: 'req-2', stageId: 'testing', outcome: 'blocked', failureCode: 'GATE_BLOCKED', artifactId: 'b1' }),
    ];
    for (const e of entries) {
      await pgArchive.recordArtifactQuality(e);
      await memArchive.recordArtifactQuality(e);
    }

    expect(await pgArchive.evaluateRequirement('req-1')).toEqual(await memArchive.evaluateRequirement('req-1'));
    expect(await pgArchive.evaluateRequirement('req-2')).toEqual(await memArchive.evaluateRequirement('req-2'));
    expect((await pgArchive.evaluateRequirement('req-1')).priority).toBe('high');
    expect((await pgArchive.evaluateRequirement('req-2')).priority).toBe('medium');

    expect(await pgArchive.listEvaluations()).toEqual(await memArchive.listEvaluations());
    expect(await pgArchive.listHighPriority()).toEqual(await memArchive.listHighPriority());
  });

  it('无记录需求 → 空评估；空 requirementId 抛错', async () => {
    const archive = new PostgresQualityArchive(pool);
    const e = await archive.evaluateRequirement('req-nope');
    expect(e.byStage).toEqual({});
    expect(e.failureRate).toBe(0);
    expect(e.priority).toBe('low');
    await expect(archive.evaluateRequirement('   ')).rejects.toThrow('requirementId 不能为空');
  });
});

describe('submitOptimization（人 review 闭环：经验入库 / 已驳回，决策落库可回溯）', () => {
  function makeWriter(): { writer: LearningKnowledgeWriter; calls: unknown[] } {
    const calls: unknown[] = [];
    const writer: LearningKnowledgeWriter = {
      writeBack: vi.fn(async (w: unknown) => {
        calls.push(w);
        return { id: 'kb-entry-1' };
      }),
    };
    return { writer, calls };
  }

  it('approve：写入知识库 + 决策落库，applied=true / writtenCount=1', async () => {
    const archive = new PostgresQualityArchive(pool);
    await record(archive, [
      makeEntry({ projectId: 'req-1', stageId: 'testing', outcome: 'failed', bhsScore: 40, artifactId: 'a1' }),
    ]);
    const { writer, calls } = makeWriter();

    const record1 = await archive.submitOptimization('req-1', 'approve', writer);

    expect(record1.applied).toBe(true);
    expect(record1.writtenCount).toBe(1);
    expect(calls).toHaveLength(1);
    const payload = calls[0] as { title: string; content: string; space: string; sourceRef: string };
    expect(payload.title).toBe('需求 req-1 质量优化建议（经验）');
    expect(payload.content).toContain('阶段 testing 失败率高');
    expect(payload.space).toBe('dlc-learning');
    expect(payload.sourceRef).toBe('requirement:req-1');

    // 决策日志可回溯（落库，非内存）
    const log = await archive.listOptimizationDecisions();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ requirementId: 'req-1', decision: 'approve', applied: true, writtenCount: 1 });
  });

  it('reject：记录「已驳回」落库，不调用写入器', async () => {
    const archive = new PostgresQualityArchive(pool);
    await record(archive, [
      makeEntry({ projectId: 'req-1', outcome: 'failed', artifactId: 'a1' }),
    ]);
    const { writer, calls } = makeWriter();

    const record1 = await archive.submitOptimization('req-1', 'reject', writer);

    expect(record1.decision).toBe('reject');
    expect(record1.applied).toBe(false);
    expect(record1.note).toContain('已驳回');
    expect(calls).toHaveLength(0);
    const log = await archive.listOptimizationDecisions();
    expect(log).toHaveLength(1);
    expect(log[0]?.decision).toBe('reject');
  });

  it('approve 未注入写入器 → 不入库，applied=false + note', async () => {
    const archive = new PostgresQualityArchive(pool);
    await record(archive, [
      makeEntry({ projectId: 'req-1', outcome: 'failed', artifactId: 'a1' }),
    ]);
    const record1 = await archive.submitOptimization('req-1', 'approve');
    expect(record1.applied).toBe(false);
    expect(record1.note).toContain('未注入知识库写入器');
  });

  it('approve 且写入器抛错 → 旁路不抛，applied=false + note（可回溯）', async () => {
    const archive = new PostgresQualityArchive(pool);
    await record(archive, [
      makeEntry({ projectId: 'req-1', outcome: 'failed', artifactId: 'a1' }),
    ]);
    const writer: LearningKnowledgeWriter = {
      writeBack: vi.fn(async () => {
        throw new Error('kb down');
      }),
    };
    const record1 = await archive.submitOptimization('req-1', 'approve', writer);
    expect(record1.applied).toBe(false);
    expect(record1.note).toContain('经验入库失败: kb down');
  });

  it('决策日志 append-only：approve + reject 都落库可回溯', async () => {
    const archive = new PostgresQualityArchive(pool);
    await record(archive, [
      makeEntry({ projectId: 'req-1', outcome: 'failed', artifactId: 'a1' }),
    ]);
    const { writer } = makeWriter();
    await archive.submitOptimization('req-1', 'approve', writer);
    await archive.submitOptimization('req-1', 'reject', writer);

    const log = await archive.listOptimizationDecisions();
    expect(log).toHaveLength(2);
    expect(log.map((r) => r.decision)).toEqual(['approve', 'reject']);
  });

  it('非法 decision / 空 requirementId 抛错', async () => {
    const archive = new PostgresQualityArchive(pool);
    await expect(
      archive.submitOptimization('req-1', 'maybe' as never),
    ).rejects.toThrow('decision 必须是 approve / reject');
    await expect(archive.submitOptimization('   ', 'reject')).rejects.toThrow('requirementId 不能为空');
  });
});

describe('持久化与构造（真落库 / 依赖倒置）', () => {
  it('持久化验证：save 后新实例（新 Pool）可读到 —— 真落库，非内存', async () => {
    const archive1 = new PostgresQualityArchive(pool);
    await record(archive1, [
      makeEntry({ projectId: 'req-persist', stageId: 'develop', outcome: 'failed', bhsScore: 30, artifactId: 'p1' }),
    ]);

    // 全新独立 Pool（另一个连接池）构造的新实例，不共享任何内存状态
    const pool2 = new pg.Pool({ connectionString: TEST_DATABASE_URL });
    try {
      const archive2 = new PostgresQualityArchive(pool2);
      const e = await archive2.evaluateRequirement('req-persist');
      expect(e.priority).toBe('high');
      expect(e.byStage.develop).toEqual({ done: 0, blocked: 0, failed: 1, avgBhs: 30 });

      const { rows } = await pool.query<{ c: number }>(
        'SELECT count(*)::int AS c FROM quality_entry WHERE project_id = $1',
        ['req-persist'],
      );
      expect(rows[0]!.c).toBe(1);
    } finally {
      await pool2.end();
    }
  });

  it('构造注入：连接串 / 配置对象 / 注入 Pool 均可工作；close() 只释放自建 Pool', async () => {
    // 连接串自建
    const repoStr = new PostgresQualityArchive(TEST_DATABASE_URL);
    await repoStr.recordArtifactQuality(makeEntry({ projectId: 'req-c', outcome: 'failed', artifactId: 'c1' }));
    await repoStr.close();

    // 配置对象自建（显式 connectionString）
    const repoCfg = new PostgresQualityArchive({ connectionString: TEST_DATABASE_URL });
    expect((await repoCfg.evaluateRequirement('req-c')).failureRate).toBe(1);
    await repoCfg.close();

    // 注入 Pool：close() 不应关闭注入的 Pool（组合根生命周期）
    const repoInj = new PostgresQualityArchive(pool);
    await repoInj.recordArtifactQuality(makeEntry({ projectId: 'req-c2', outcome: 'failed', artifactId: 'c2' }));
    await repoInj.close();
    expect((await repoInj.evaluateRequirement('req-c2')).failureRate).toBe(1);
    // 全局 pool 仍可用（close 未误关）
    await pool.query('SELECT 1');
  });
});
