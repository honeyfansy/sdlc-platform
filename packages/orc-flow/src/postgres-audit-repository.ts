/**
 * M-ORC-01 — Postgres 审计日志仓储（AuditRepository 的 Postgres 实现，真实 DB 接线第四步，N-08 审计要求）。
 *
 * 与 InMemoryAuditRepository 实现同一 `AuditRepository` 接口（签名零改动），把审计记录
 * 持久化到 Postgres 的 `audit_log` 表（一行 = 一条不可变审计事实）：
 * - **append-only**：`append` 为纯 INSERT（无 UPDATE/DELETE），`id bigserial` 单调主键；
 * - `list` 按 projectId/stageId 过滤，`ORDER BY timestamp ASC, id ASC`（同毫秒内按写入序稳定）；
 * - snake_case 列 ↔ camelCase AuditRecord 字段一一对应（action/actor/project_id/stage_id/
 *   request_id/decision/reason/timestamp）。
 *
 * 连接管理（依赖倒置，同 PostgresPipelineStateStore / PostgresTemplateRepository /
 * PostgresArtifactMetadataStore）：Pool 由组合根/调用方注入，本类不负责 close；仅在自建 Pool
 * （连接串 / PoolConfig / DATABASE_URL）时提供 `close()` 供调用方释放。
 *
 * 依赖边界（AT-1）：仅 import @dlc/contracts（type）+ pg + node:*。
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import type { AuditAction, AuditListFilter, AuditRecord, AuditRepository } from './audit-repository.js';

/** 本地开发默认连接串（密码为本地测试值，仅缺省 DATABASE_URL 时兜底；生产必须用 env 注入） */
const DEFAULT_DATABASE_URL = 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc';

/** 构造入参：注入的 Pool，或连接串 / PoolConfig（此时自建 Pool，DATABASE_URL 优先，缺省走默认连接串） */
export type PostgresAuditRepositoryOptions = pg.Pool | pg.PoolConfig | string;

/**
 * 幂等建表（DDL 真源：src/sql/001-audit-log.sql，运行时读取，无第二份拷贝；build 时随包复制到 dist/sql）。
 * 单条多语句执行：pg 的简单查询协议允许一次发送多条语句（无参数绑定）。
 */
export async function ensureAuditLogSchema(pool: pg.Pool): Promise<void> {
  const ddl = readFileSync(new URL('./sql/001-audit-log.sql', import.meta.url), 'utf8');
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

/** audit_log 行（timestamp timestamptz 由 pg 解析为 Date） */
interface AuditLogRow {
  id: string;
  action: string;
  actor: string;
  project_id: string;
  stage_id: string | null;
  request_id: string | null;
  decision: string | null;
  reason: string | null;
  timestamp: Date;
}

/**
 * Postgres 审计仓储（真实 DB 持久化，append-only 审计链）。
 * 用法：`new PostgresAuditRepository(pool)`（注入 Pool）；或传连接串 / PoolConfig 自建。
 */
export class PostgresAuditRepository implements AuditRepository {
  private readonly pool: pg.Pool;
  private readonly ownsPool: boolean;

  constructor(poolOrConfig?: PostgresAuditRepositoryOptions) {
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

  /** append-only：纯 INSERT（无 UPDATE/DELETE），一行 = 一条不可变审计事实 */
  async append(record: AuditRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO audit_log
         (action, actor, project_id, stage_id, request_id, decision, reason, timestamp)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)`,
      [
        record.action,
        record.actor,
        record.projectId,
        record.stageId ?? null,
        record.requestId ?? null,
        record.decision ?? null,
        record.reason ?? null,
        record.timestamp,
      ],
    );
  }

  /** 按 filter 查询（projectId / stageId / order / limit / offset），ORDER BY timestamp {asc|desc}, id {asc|desc} */
  async list(filter?: AuditListFilter): Promise<AuditRecord[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filter?.projectId !== undefined) {
      params.push(filter.projectId);
      conditions.push(`project_id = $${params.length}`);
    }
    if (filter?.stageId !== undefined) {
      params.push(filter.stageId);
      conditions.push(`stage_id = $${params.length}`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const dir = filter?.order === 'desc' ? 'DESC' : 'ASC';
    let sql = `SELECT id, action, actor, project_id, stage_id, request_id, decision, reason, timestamp
       FROM audit_log
       ${where}
       ORDER BY timestamp ${dir}, id ${dir}`;
    if (filter?.limit !== undefined) {
      params.push(filter.limit);
      sql += ` LIMIT $${params.length}`;
    }
    if (filter?.offset !== undefined) {
      params.push(filter.offset);
      sql += ` OFFSET $${params.length}`;
    }
    const { rows } = await this.pool.query<AuditLogRow>(sql, params);
    return rows.map(toAuditRecord);
  }

  /** 命中数（COUNT，与 list 同过滤，不含 limit/offset）。 */
  async count(filter?: { projectId?: string; stageId?: string }): Promise<number> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filter?.projectId !== undefined) {
      params.push(filter.projectId);
      conditions.push(`project_id = $${params.length}`);
    }
    if (filter?.stageId !== undefined) {
      params.push(filter.stageId);
      conditions.push(`stage_id = $${params.length}`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const { rows } = await this.pool.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM audit_log ${where}`,
      params,
    );
    return Number(rows[0]?.n ?? 0);
  }
}

/** 行 → AuditRecord（timestamp Date → ISO 字符串；NULL 列 → undefined） */
function toAuditRecord(row: AuditLogRow): AuditRecord {
  return {
    action: row.action as AuditAction,
    actor: row.actor,
    projectId: row.project_id,
    stageId: row.stage_id ?? undefined,
    requestId: row.request_id ?? undefined,
    decision: row.decision ?? undefined,
    reason: row.reason ?? undefined,
    timestamp: row.timestamp.toISOString(),
  };
}
