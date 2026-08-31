/**
 * @dlc/quality-archive — Postgres 质量档案（真实持久化，重启不丢）。
 *
 * 与 InMemoryQualityArchive 实现同一组接口（签名零改动，组合根注入真实实现）：
 *  - QualityArchive（@dlc/contracts-internal 接缝，M-QA-01）：recordArtifactQuality（append-only，
 *    旁路）/ summarizeSince（双周汇总）；
 *  - RequirementLearningArchive（本包学习闭环接缝，缺口⑱⑲）：evaluateRequirement /
 *    listEvaluations / listHighPriority / submitOptimization（人 review 闭环，经验入库）；
 *    额外与 InMemory 对齐实现 listOptimizationDecisions（决策日志 append-only 审计）。
 *
 * 与 org 的 postgres 模式一致（读 org/postgres-org-repository.ts 照做）：
 *  - DDL 真源 src/sql/001-quality-archive.sql，ensureQualitySchema(pool) 幂等执行（build 时随包复制到 dist/sql）；
 *  - 连接管理（依赖倒置）：Pool 由组合根注入，本类仅在自建 Pool（连接串 / PoolConfig / DATABASE_URL）时
 *    提供 close()；注入的 Pool 不负责关闭。
 *  - 聚合复用本包纯函数（buildRequirementEvaluation / generateQualitySuggestions / roundTo1 语义），
 *    与 InMemory 结果逐位一致（确定性）。
 *
 * 依赖边界（AT-1）：仅 import @dlc/contracts-internal（type）+ node:* + pg（不依赖任何 orc-* 包）。
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import type {
  ArtifactQualityEntry,
  QualityArchive,
  QualitySummary,
  StageQualityAggregate,
} from '@dlc/contracts-internal';
import type {
  LearningKnowledgeWriter,
  OptimizationDecision,
  OptimizationDecisionRecord,
  RequirementEvaluation,
  RequirementLearningArchive,
} from './index.js';
import { buildRequirementEvaluation, generateQualitySuggestions } from './index.js';

const DEFAULT_DATABASE_URL = 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc';

/** 构造入参：注入的 Pool，或连接串 / PoolConfig（此时自建 Pool，DATABASE_URL 优先，缺省走默认连接串） */
export type PostgresQualityArchiveOptions = pg.Pool | pg.PoolConfig | string;

/**
 * 幂等建表（DDL 真源：src/sql/001-quality-archive.sql，运行时读取，无第二份拷贝；build 时随包复制到 dist/sql）。
 * 单条多语句执行：pg 的简单查询协议允许一次发送多条语句（无参数绑定）。
 */
export async function ensureQualitySchema(pool: pg.Pool): Promise<void> {
  const ddl = readFileSync(new URL('./sql/001-quality-archive.sql', import.meta.url), 'utf8');
  await pool.query(ddl);
}

/** 鸭子类型判定注入的 Pool（query + end 方法；PoolConfig 只是连接参数对象，无方法），避免 dual-package instanceof 失效 */
function isPgPool(value: unknown): value is pg.Pool {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as pg.Pool).query === 'function' &&
    typeof (value as pg.Pool).end === 'function'
  );
}

/** 解析自建 Pool 的连接串：显式值 > env DATABASE_URL > 本地默认值（调用方保证已排除注入的 Pool） */
function resolveConnectionString(poolOrConfig: pg.PoolConfig | string | undefined): string {
  if (typeof poolOrConfig === 'string') {
    return poolOrConfig.trim() === ''
      ? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL
      : poolOrConfig;
  }
  if (poolOrConfig !== undefined) {
    return poolOrConfig.connectionString ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
  }
  return process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
}

/** quality_entry 行（映射 ArtifactQualityEntry；created_at timestamptz → Date） */
interface QualityEntryRow {
  id: string;
  project_id: string;
  stage_id: string;
  artifact_id: string;
  trace_id: string;
  outcome: ArtifactQualityEntry['outcome'];
  bhs_score: number | null;
  failure_code: string | null;
  reason: string | null;
  tokens: number | null;
  retries: number | null;
  created_at: Date;
}

const QUALITY_ENTRY_COLUMNS =
  'id, project_id, stage_id, artifact_id, trace_id, outcome, bhs_score, failure_code, reason, tokens, retries, created_at';

function rowToEntry(row: QualityEntryRow): ArtifactQualityEntry {
  return {
    projectId: row.project_id,
    stageId: row.stage_id,
    artifactId: row.artifact_id,
    traceId: row.trace_id,
    outcome: row.outcome,
    ...(row.bhs_score !== null ? { bhsScore: row.bhs_score } : {}),
    ...(row.failure_code !== null ? { failureCode: row.failure_code } : {}),
    ...(row.reason !== null ? { reason: row.reason } : {}),
    ...(row.tokens !== null ? { tokens: row.tokens } : {}),
    ...(row.retries !== null ? { retries: row.retries } : {}),
    timestamp: row.created_at.toISOString(),
  };
}

/** summarizeSince 的按阶段聚合行（SQL 侧 GROUP BY 输出） */
interface StageAggRow {
  stage_id: string;
  done: number;
  blocked: number;
  failed: number;
  avg_bhs: number | null;
  bhs_count: number;
}

function roundTo1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Postgres 质量档案（真实 DB 持久化，重启不丢）。
 * 用法：`new PostgresQualityArchive(pool)`（注入 Pool）；或传连接串 / PoolConfig 自建。
 */
export class PostgresQualityArchive implements QualityArchive, RequirementLearningArchive {
  private readonly pool: pg.Pool;
  private readonly ownsPool: boolean;

  constructor(poolOrConfig?: PostgresQualityArchiveOptions) {
    if (isPgPool(poolOrConfig)) {
      // 注入的 Pool：依赖倒置，本类不负责关闭（生命周期归组合根）
      this.pool = poolOrConfig;
      this.ownsPool = false;
    } else {
      // 连接串 / PoolConfig / 无参：自建 Pool（连接串解析：显式值 > env DATABASE_URL > 默认值）
      const connectionString = resolveConnectionString(poolOrConfig);
      const config: pg.PoolConfig =
        typeof poolOrConfig === 'object' && poolOrConfig !== null
          ? { ...poolOrConfig, connectionString }
          : { connectionString };
      this.pool = new pg.Pool(config);
      this.ownsPool = true;
    }
  }

  /** 仅自建 Pool 时负责关闭；注入的 Pool 由组合根管理（调用方负责） */
  async close(): Promise<void> {
    if (this.ownsPool) {
      await this.pool.end();
    }
  }

  // =========================================================================
  // QualityArchive（@dlc/contracts-internal，M-QA-01）
  // =========================================================================

  /**
   * 记录一次产物质量（BHS + 成败记录）：INSERT 一行（id 应用层 randomUUID，无重复写语义），
   * append-only。**旁路**：写入失败只记日志不抛（质量档案哲学，与 InMemory 同）。
   */
  async recordArtifactQuality(entry: ArtifactQualityEntry): Promise<void> {
    try {
      await this.pool.query(
        `INSERT INTO quality_entry
           (id, project_id, stage_id, artifact_id, trace_id, outcome, bhs_score,
            failure_code, reason, tokens, retries, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (id) DO NOTHING`,
        [
          randomUUID(),
          entry.projectId,
          entry.stageId,
          entry.artifactId,
          entry.traceId,
          entry.outcome,
          entry.bhsScore ?? null,
          entry.failureCode ?? null,
          entry.reason ?? null,
          entry.tokens ?? null,
          entry.retries ?? null,
          new Date(entry.timestamp),
        ],
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[quality-archive] 质量记录入库失败（artifact=${entry.artifactId}）: ${msg}`);
    }
  }

  /**
   * 双周汇总：SQL GROUP BY stage_id 聚合 done/blocked/failed + AVG(bhs_score)（窗口 created_at >= since），
   * suggestions 复用 generateQualitySuggestions；整体 avgBhs 语义与 InMemory 一致（窗口内全部 BHS 记录均值）。
   */
  async summarizeSince(since: string): Promise<QualitySummary> {
    const { rows } = await this.pool.query<StageAggRow>(
      `SELECT stage_id,
              count(*) FILTER (WHERE outcome = 'done')::int    AS done,
              count(*) FILTER (WHERE outcome = 'blocked')::int  AS blocked,
              count(*) FILTER (WHERE outcome = 'failed')::int   AS failed,
              avg(bhs_score)::float8                            AS avg_bhs,
              count(bhs_score)::int                             AS bhs_count
         FROM quality_entry
        WHERE created_at >= $1
        GROUP BY stage_id
        ORDER BY stage_id`,
      [since],
    );
    const byStage: Record<string, StageQualityAggregate> = {};
    let totalSamples = 0;
    for (const r of rows) {
      totalSamples += r.done + r.blocked + r.failed;
      const agg: StageQualityAggregate = { done: r.done, blocked: r.blocked, failed: r.failed };
      if (r.bhs_count > 0 && r.avg_bhs !== null) agg.avgBhs = roundTo1(r.avg_bhs);
      byStage[r.stage_id] = agg;
    }
    const overall = await this.pool.query<{ avg_bhs: number | null }>(
      `SELECT avg(bhs_score)::float8 AS avg_bhs
         FROM quality_entry
        WHERE created_at >= $1 AND bhs_score IS NOT NULL`,
      [since],
    );
    const avgBhs = overall.rows[0]?.avg_bhs;
    return {
      since,
      byStage,
      totalSamples,
      ...(avgBhs !== null && avgBhs !== undefined ? { avgBhs: roundTo1(avgBhs) } : {}),
      suggestions: generateQualitySuggestions(byStage),
    };
  }

  // =========================================================================
  // RequirementLearningArchive（缺口⑱⑲：按需求评估 + 优先级 + 人 review 闭环）
  // =========================================================================

  /** 按单条需求评估（需求即项目：project_id 即 requirement_id）。 */
  async evaluateRequirement(requirementId: string): Promise<RequirementEvaluation> {
    const id = requirementId.trim();
    if (id === '') throw new Error('requirementId 不能为空');
    return buildRequirementEvaluation(id, await this.entriesByProject(id));
  }

  /** 全部有记录需求的评估（requirementId 升序，确定性输出；单查询分组，无 N+1）。 */
  async listEvaluations(): Promise<RequirementEvaluation[]> {
    const { rows } = await this.pool.query<QualityEntryRow>(
      `SELECT ${QUALITY_ENTRY_COLUMNS} FROM quality_entry ORDER BY project_id, created_at, id`,
    );
    // ORDER BY project_id 保证同需求连续 → 按 Map 插入序分组即 requirementId 升序（与 InMemory .sort() 一致）
    const grouped = new Map<string, ArtifactQualityEntry[]>();
    for (const r of rows) {
      const list = grouped.get(r.project_id) ?? [];
      list.push(rowToEntry(r));
      grouped.set(r.project_id, list);
    }
    const out: RequirementEvaluation[] = [];
    for (const [requirementId, entries] of grouped) {
      out.push(buildRequirementEvaluation(requirementId, entries));
    }
    return out;
  }

  /** 高优先级问题即时呈现：返回 priority=high 的评估（供使用者判断要不要优化）。 */
  async listHighPriority(): Promise<RequirementEvaluation[]> {
    const all = await this.listEvaluations();
    return all.filter((e) => e.priority === 'high');
  }

  /**
   * 人 review 后的优化决策（与 InMemory 同逻辑，唯一差异：决策记录落库 quality_optimization_decision）：
   *  - decision=approve：把该需求的评估建议写入知识库（writer.writeBack，经验入库）；
   *  - decision=reject：记录「已驳回」（不采纳，不写入）。
   * writer 为可选结构性写入器；未注入 / 无建议 / 写入失败 → applied=false + note，**旁路**不抛。
   */
  async submitOptimization(
    requirementId: string,
    decision: OptimizationDecision,
    writer?: LearningKnowledgeWriter,
  ): Promise<OptimizationDecisionRecord> {
    const id = requirementId.trim();
    if (id === '') throw new Error('requirementId 不能为空');
    if (decision !== 'approve' && decision !== 'reject') {
      throw new Error(`decision 必须是 approve / reject，收到: ${String(decision)}`);
    }
    const at = new Date().toISOString();

    if (decision === 'reject') {
      const record: OptimizationDecisionRecord = {
        requirementId: id,
        decision,
        at,
        applied: false,
        writtenCount: 0,
        note: '已驳回：该需求的优化建议不采纳',
      };
      await this.persistDecision(record);
      return record;
    }

    // approve：经验入库。改规则（L1/L2/L3 规则清单）留 TODO ——
    // TODO(规则引擎接线)：改规则 = 把评估建议落成 L1 脚本（JSON Schema）/ L2 规则（OPA/grep）/
    //   L3 LLM 提示词变更；需 orc-gate 规则清单与 prompt-library 提供 update API 后在此接线，
    //   集成阶段完成（当前仅经验入库，规则修改待规则引擎入口就绪）。
    const evaluation = buildRequirementEvaluation(id, await this.entriesByProject(id));
    if (evaluation.suggestions.length === 0) {
      const record: OptimizationDecisionRecord = {
        requirementId: id,
        decision,
        at,
        applied: false,
        writtenCount: 0,
        note: '该需求无优化建议，未写入知识库',
      };
      await this.persistDecision(record);
      return record;
    }
    if (writer === undefined) {
      const record: OptimizationDecisionRecord = {
        requirementId: id,
        decision,
        at,
        applied: false,
        writtenCount: 0,
        note: '未注入知识库写入器，经验未入库',
      };
      await this.persistDecision(record);
      return record;
    }

    try {
      await writer.writeBack({
        title: `需求 ${id} 质量优化建议（经验）`,
        content: evaluation.suggestions.join('\n'),
        space: 'dlc-learning',
        sourceRef: `requirement:${id}`,
        type: 'experience',
        tags: ['learning-loop', 'quality-optimization'],
        confidence: 0.8,
      });
      const record: OptimizationDecisionRecord = {
        requirementId: id,
        decision,
        at,
        applied: true,
        writtenCount: 1,
        note: '经验已入库（knowledgeLibrary.writeBack）',
      };
      await this.persistDecision(record);
      return record;
    } catch (err) {
      // 旁路哲学：知识库写入失败响亮记日志但不抛，决策记录 applied=false 可回溯
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[quality-archive] 经验入库失败（requirement=${id}）: ${msg}`);
      const record: OptimizationDecisionRecord = {
        requirementId: id,
        decision,
        at,
        applied: false,
        writtenCount: 0,
        note: `经验入库失败: ${msg}`,
      };
      await this.persistDecision(record);
      return record;
    }
  }

  /** 人 review 决策日志（append-only 审计，供回溯 approve/reject 记录）。 */
  async listOptimizationDecisions(): Promise<OptimizationDecisionRecord[]> {
    const { rows } = await this.pool.query<OptimizationDecisionRow>(
      `SELECT requirement_id, decision, at, applied, written_count, note
         FROM quality_optimization_decision
        ORDER BY created_at, id`,
    );
    return rows.map((r) => ({
      requirementId: r.requirement_id,
      decision: r.decision as OptimizationDecision,
      at: r.at,
      applied: r.applied,
      writtenCount: r.written_count,
      ...(r.note !== null ? { note: r.note } : {}),
    }));
  }

  // =========================================================================
  // 私有：行查询 / 决策落库
  // =========================================================================

  private async entriesByProject(projectId: string): Promise<ArtifactQualityEntry[]> {
    const { rows } = await this.pool.query<QualityEntryRow>(
      `SELECT ${QUALITY_ENTRY_COLUMNS} FROM quality_entry WHERE project_id = $1 ORDER BY created_at, id`,
      [projectId],
    );
    return rows.map(rowToEntry);
  }

  /** 决策记录落库（append-only 审计；失败只记日志不抛，与 submitOptimization 旁路哲学一致）。 */
  private async persistDecision(record: OptimizationDecisionRecord): Promise<void> {
    try {
      await this.pool.query(
        `INSERT INTO quality_optimization_decision
           (id, requirement_id, decision, at, applied, written_count, note)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [
          randomUUID(),
          record.requirementId,
          record.decision,
          record.at,
          record.applied,
          record.writtenCount,
          record.note ?? null,
        ],
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `[quality-archive] 优化决策落库失败（requirement=${record.requirementId}）: ${msg}`,
      );
    }
  }
}

/** quality_optimization_decision 行（映射 OptimizationDecisionRecord；created_at 仅作排序键） */
interface OptimizationDecisionRow {
  requirement_id: string;
  decision: string;
  at: string;
  applied: boolean;
  written_count: number;
  note: string | null;
}
