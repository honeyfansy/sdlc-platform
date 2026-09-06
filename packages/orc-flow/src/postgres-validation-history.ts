/**
 * M-ORC-01 — Postgres 校验历史仓储（ValidationHistory 的 Postgres 实现，Phase 1 去内存化）。
 *
 * 与 InMemoryValidationHistory 实现同一 `ValidationHistory` 接口（签名零改动），把校验记录
 * 持久化到 Postgres 的 `validation_record` 表（一行 = 一条不可变校验事实）：
 * - **append-only**：`append` 只 INSERT（无 UPDATE/DELETE API）；`ON CONFLICT (id) DO UPDATE`
 *   仅兜底「同 id 幂等覆盖」——与 InMemoryValidationHistory 的 Map.set 语义一致（引擎 id 为
 *   vh-<seq> 进程内单调，单进程内不冲突；多 api 实例各自起算可能撞 id，最后写入者胜，旁路不报错）；
 * - `listByProject` / `listByStage` 按 projectId/stageId 过滤，`ORDER BY timestamp DESC, seq DESC`
 *   —— 新→旧，同时间戳按写入序倒序（对齐 InMemory 的排序语义）；
 * - snake_case 列 ↔ camelCase ValidationRecord 字段一一对应（id/project_id/stage_id/
 *   trace_id/outcome/violations/decided_by/timestamp/artifact_version）。
 *
 * 连接管理（依赖倒置，同 PostgresAuditRepository / PostgresPipelineStateStore /
 * PostgresArtifactMetadataStore）：Pool 由组合根/调用方注入，本类不负责 close；仅在自建 Pool
 * （连接串 / PoolConfig / DATABASE_URL）时提供 `close()` 供调用方释放。
 *
 * 依赖边界（AT-1）：仅 import pg + node:* + 本包类型（不依赖任何 orc-* 包）。
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import type { ValidationHistory, ValidationOutcome, ValidationRecord } from './validation-history.js';

/** 本地开发默认连接串（密码为本地测试值，仅缺省 DATABASE_URL 时兜底；生产必须用 env 注入） */
const DEFAULT_DATABASE_URL = 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc';

/** 构造入参：注入的 Pool，或连接串 / PoolConfig（此时自建 Pool，DATABASE_URL 优先，缺省走默认连接串） */
export type PostgresValidationHistoryOptions = pg.Pool | pg.PoolConfig | string;

/**
 * 幂等建表（DDL 真源：src/sql/001-validation-record.sql，运行时读取，无第二份拷贝；build 时随包复制到 dist/sql）。
 * 单条多语句执行：pg 的简单查询协议允许一次发送多条语句（无参数绑定）。
 */
export async function ensureValidationHistorySchema(pool: pg.Pool): Promise<void> {
  const ddl = readFileSync(new URL('./sql/001-validation-record.sql', import.meta.url), 'utf8');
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

/** validation_record 行（timestamp timestamptz → Date；violations text[] → string[]；seq 仅作排序键） */
interface ValidationRecordRow {
  id: string;
  project_id: string;
  stage_id: string;
  trace_id: string;
  outcome: string;
  violations: string[];
  decided_by: string;
  timestamp: Date;
  artifact_version: string | null;
}

const VALIDATION_RECORD_COLUMNS =
  'id, project_id, stage_id, trace_id, outcome, violations, decided_by, timestamp, artifact_version';

/**
 * Postgres 校验历史仓储（真实 DB 持久化，append-only 校验留痕）。
 * 用法：`new PostgresValidationHistory(pool)`（注入 Pool）；或传连接串 / PoolConfig 自建。
 */
export class PostgresValidationHistory implements ValidationHistory {
  private readonly pool: pg.Pool;
  private readonly ownsPool: boolean;

  constructor(poolOrConfig?: PostgresValidationHistoryOptions) {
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

  /**
   * append-only：纯 INSERT（无 UPDATE/DELETE API）；`ON CONFLICT (id) DO UPDATE` 兜底
   * 「同 id 幂等覆盖」——与 InMemoryValidationHistory 的 Map.set 语义一致（多 api 实例撞 id
   * 时最后写入者胜，旁路不报错）。
   */
  async append(record: ValidationRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO validation_record
         (id, project_id, stage_id, trace_id, outcome, violations, decided_by, timestamp, artifact_version)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::timestamptz,$9)
       ON CONFLICT (id) DO UPDATE SET
         project_id       = EXCLUDED.project_id,
         stage_id         = EXCLUDED.stage_id,
         trace_id         = EXCLUDED.trace_id,
         outcome          = EXCLUDED.outcome,
         violations       = EXCLUDED.violations,
         decided_by       = EXCLUDED.decided_by,
         timestamp        = EXCLUDED.timestamp,
         artifact_version = EXCLUDED.artifact_version`,
      [
        record.id,
        record.projectId,
        record.stageId,
        record.traceId,
        record.outcome,
        record.violations,
        record.decidedBy,
        record.timestamp,
        record.artifactVersion ?? null,
      ],
    );
  }

  /** 按 id 取单条（详情/导出；不存在 → undefined） */
  async get(id: string): Promise<ValidationRecord | undefined> {
    const { rows } = await this.pool.query<ValidationRecordRow>(
      `SELECT ${VALIDATION_RECORD_COLUMNS} FROM validation_record WHERE id = $1`,
      [id],
    );
    const row = rows[0];
    return row === undefined ? undefined : rowToRecord(row);
  }

  /** 按项目（需求）查全部阶段校验记录，**新→旧**（timestamp DESC，同时间戳按写入序倒序） */
  async listByProject(projectId: string, pagination?: { limit?: number; offset?: number }): Promise<ValidationRecord[]> {
    return this.list({ projectId }, pagination);
  }

  /** 按项目 + 阶段查校验记录，**新→旧**（timestamp DESC，同时间戳按写入序倒序） */
  async listByStage(projectId: string, stageId: string, pagination?: { limit?: number; offset?: number }): Promise<ValidationRecord[]> {
    return this.list({ projectId, stageId }, pagination);
  }

  async countByProject(projectId: string): Promise<number> {
    return this.count({ projectId });
  }

  async countByStage(projectId: string, stageId: string): Promise<number> {
    return this.count({ projectId, stageId });
  }

  private async count(filter: { projectId?: string; stageId?: string }): Promise<number> {
    const { where, params } = this.where(filter);
    const { rows } = await this.pool.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM validation_record ${where}`,
      params,
    );
    return Number(rows[0]?.n ?? 0);
  }

  private where(filter: { projectId?: string; stageId?: string }): { where: string; params: unknown[] } {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filter.projectId !== undefined) {
      params.push(filter.projectId);
      conditions.push(`project_id = $${params.length}`);
    }
    if (filter.stageId !== undefined) {
      params.push(filter.stageId);
      conditions.push(`stage_id = $${params.length}`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    return { where, params };
  }

  /** 过滤 + 新→旧：timestamp DESC；同时间戳按 seq DESC（后写入的"更新"，对齐 InMemory 语义） */
  private async list(filter: { projectId?: string; stageId?: string }, pagination?: { limit?: number; offset?: number }): Promise<ValidationRecord[]> {
    const { where, params } = this.where(filter);
    let sql = `SELECT ${VALIDATION_RECORD_COLUMNS}
         FROM validation_record
         ${where}
        ORDER BY timestamp DESC, seq DESC`;
    if (pagination?.limit !== undefined) {
      params.push(pagination.limit);
      sql += ` LIMIT $${params.length}`;
    }
    if (pagination?.offset !== undefined) {
      params.push(pagination.offset);
      sql += ` OFFSET $${params.length}`;
    }
    const { rows } = await this.pool.query<ValidationRecordRow>(sql, params);
    return rows.map(rowToRecord);
  }
}

/** 行 → ValidationRecord（timestamp Date → ISO 字符串；violations text[] → string[]；NULL 列 → undefined） */
function rowToRecord(row: ValidationRecordRow): ValidationRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    stageId: row.stage_id,
    traceId: row.trace_id,
    outcome: row.outcome as ValidationOutcome,
    violations: row.violations,
    decidedBy: row.decided_by,
    timestamp: row.timestamp.toISOString(),
    ...(row.artifact_version !== null ? { artifactVersion: row.artifact_version } : {}),
  };
}
