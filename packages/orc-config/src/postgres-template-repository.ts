/**
 * M-ORC-05 — Postgres 模板仓储（TemplateRepository 的 Postgres 实现，配置即数据外置第一步）。
 *
 * 与 InMemoryTemplateRepository 实现同一 `TemplateRepository` 接口（签名零改动），
 * 把 FlowTemplate 持久化到 Postgres 的 `flow_template` 版本行表（F-1004 版本化）：
 * - 主键 (id, version)，同 id@version 的 save 为 UPSERT 幂等覆盖；
 * - nodes 存 jsonb（FlowTemplate.nodes 序列化），读取时由 pg 自动解析；
 * - 列表按 version 新→旧排序，语义与 compareVersions 对齐（SQL 字符串序无法表达 v10 > v9，故 JS 排序）。
 *
 * 连接管理（依赖倒置）：Pool 由组合根/调用方注入，本类不负责 close；
 * 仅在自建 Pool（连接串 / PoolConfig / DATABASE_URL）时提供 `close()` 供调用方释放。
 *
 * 依赖边界（AT-1）：仅 import @dlc/contracts（type）+ pg + node:*。
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import type { FlowTemplate, StageNode } from '@dlc/contracts';
import { compareVersions, type TemplateRepository } from './template-repository.js';

/** 本地开发默认连接串（密码为本地测试值，仅缺省 DATABASE_URL 时兜底；生产必须用 env 注入） */
const DEFAULT_DATABASE_URL = 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc';

/** 构造入参：注入的 Pool，或连接串 / PoolConfig（此时自建 Pool，DATABASE_URL 优先，缺省走默认连接串） */
export type PostgresTemplateRepositoryOptions = pg.Pool | pg.PoolConfig | string;

/**
 * 幂等建表（DDL 真源：src/sql/001-flow-template.sql，运行时读取，无第二份拷贝；build 时随包复制到 dist/sql）。
 * 单条多语句执行：pg 的简单查询协议允许一次发送多条语句（无参数绑定）。
 */
export async function ensureFlowTemplateSchema(pool: pg.Pool): Promise<void> {
  const ddl = readFileSync(new URL('./sql/001-flow-template.sql', import.meta.url), 'utf8');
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

/** flow_template 行（映射 FlowTemplate 字段；时间戳列 timestamptz → Date，可空） */
interface FlowTemplateRow {
  id: string;
  version: string;
  name: string;
  scope: FlowTemplate['scope'];
  status: FlowTemplate['status'];
  nodes: unknown;
  changelog: string | null;
  created_at: Date | null;
  updated_at: Date | null;
}

function rowToTemplate(row: FlowTemplateRow): FlowTemplate {
  return {
    id: row.id,
    version: row.version,
    name: row.name,
    scope: row.scope,
    status: row.status,
    nodes: row.nodes as StageNode[],
    ...(row.changelog != null ? { changelog: row.changelog } : {}),
    ...(row.created_at != null ? { createdAt: row.created_at.toISOString() } : {}),
    ...(row.updated_at != null ? { updatedAt: row.updated_at.toISOString() } : {}),
  };
}

/**
 * Postgres 模板仓储（真实 DB 持久化，重启不丢）。
 * 用法：`new PostgresTemplateRepository(pool)`（注入 Pool）；或传连接串 / PoolConfig 自建。
 */
export class PostgresTemplateRepository implements TemplateRepository {
  private readonly pool: pg.Pool;
  private readonly ownsPool: boolean;

  constructor(poolOrConfig?: PostgresTemplateRepositoryOptions) {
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

  /** UPSERT：同 id@version 幂等覆盖（F-1004 版本行语义） */
  async save(template: FlowTemplate): Promise<void> {
    const params = [
      template.id,
      template.version,
      template.name,
      template.scope,
      template.status,
      JSON.stringify(template.nodes),
      template.changelog ?? null,
      template.createdAt ?? null,
      template.updatedAt ?? null,
    ];
    await this.pool.query(
      `INSERT INTO flow_template
         (id, version, name, scope, status, nodes, changelog, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)
       ON CONFLICT (id, version) DO UPDATE SET
         name       = EXCLUDED.name,
         scope      = EXCLUDED.scope,
         status     = EXCLUDED.status,
         nodes      = EXCLUDED.nodes,
         changelog  = EXCLUDED.changelog,
         created_at = EXCLUDED.created_at,
         updated_at = EXCLUDED.updated_at`,
      params,
    );
  }

  /** 取指定版本；不存在返回 undefined */
  async get(id: string, version: string): Promise<FlowTemplate | undefined> {
    const { rows } = await this.pool.query<FlowTemplateRow>(
      `SELECT id, version, name, scope, status, nodes, changelog, created_at, updated_at
       FROM flow_template
       WHERE id = $1 AND version = $2`,
      [id, version],
    );
    const row = rows[0];
    return row === undefined ? undefined : rowToTemplate(row);
  }

  /** 列出模板；不传 id 列出全部；按版本 新→旧 排序（与 compareVersions 语义一致） */
  async list(id?: string): Promise<FlowTemplate[]> {
    const { rows } =
      id === undefined
        ? await this.pool.query<FlowTemplateRow>(
            `SELECT id, version, name, scope, status, nodes, changelog, created_at, updated_at
             FROM flow_template`,
          )
        : await this.pool.query<FlowTemplateRow>(
            `SELECT id, version, name, scope, status, nodes, changelog, created_at, updated_at
             FROM flow_template
             WHERE id = $1`,
            [id],
          );
    // compareVersions 解析数值段（v10.0.0 > v9.0.0），SQL 字符串序无法对齐，故在 JS 排序（模板量级小，全量可接受）
    return rows
      .map((row) => rowToTemplate(row))
      .sort((a, b) => compareVersions(b.version, a.version));
  }

  /** 物理删除指定 id@version（DELETE 版本行；不存在时影响 0 行，幂等） */
  async delete(id: string, version: string): Promise<void> {
    await this.pool.query('DELETE FROM flow_template WHERE id = $1 AND version = $2', [id, version]);
  }
}
