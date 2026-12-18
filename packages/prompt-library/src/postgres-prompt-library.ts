/**
 * @dlc/prompt-library — Postgres prompt 模板库（真实持久化，重启不丢）。
 *
 * 与 InMemoryPromptLibrary 实现同一 `PromptLibrary` 接口（签名零改动，组合根注入真实实现）：
 *  - save：按 id 的 UPSERT（同 id 覆盖含版本/内容/标签，与 InMemory 的 Map.set 语义一致）；
 *  - get / listByStage / list：模板查询（tags JSONB 往返，createdAt/updatedAt ISO 保留）。
 *
 * 与 org 的 postgres 模式一致（读 org/postgres-org-repository.ts 照做）：
 *  - DDL 真源 src/sql/001-prompt.sql，ensurePromptSchema(pool) 幂等执行（build 时随包复制到 dist/sql）；
 *  - 连接管理（依赖倒置）：Pool 由组合根注入，本类仅在自建 Pool（连接串 / PoolConfig / DATABASE_URL）
 *    时提供 close()；注入的 Pool 不负责关闭。
 *
 * 依赖边界（AT-1）：仅 import 本包类型 + pg + node:*（不依赖任何 orc-* 包）。
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import type { ForkPromptInput, PromptLibrary, PromptTemplate } from './index.js';

const DEFAULT_DATABASE_URL = 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc';

/** 构造入参：注入的 Pool，或连接串 / PoolConfig（此时自建 Pool，DATABASE_URL 优先，缺省走默认连接串） */
export type PostgresPromptLibraryOptions = pg.Pool | pg.PoolConfig | string;

/**
 * 幂等建表（DDL 真源：src/sql/001-prompt.sql，运行时读取，无第二份拷贝；build 时随包复制到 dist/sql）。
 * 单条多语句执行：pg 的简单查询协议允许一次发送多条语句（无参数绑定）。
 */
export async function ensurePromptSchema(pool: pg.Pool): Promise<void> {
  const ddl = readFileSync(new URL('./sql/001-prompt.sql', import.meta.url), 'utf8');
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

/** prompt_template 行（映射 PromptTemplate；tags jsonb → string[]，时间戳 timestamptz → Date） */
interface PromptTemplateRow {
  id: string;
  name: string;
  stage_id: string;
  version: string;
  content: string;
  conventions: string | null;
  tags: string[] | null;
  scope: string | null;
  forked_from: { id: string; version: string } | null;
  created_at: Date | null;
  updated_at: Date | null;
}

const PROMPT_TEMPLATE_COLUMNS =
  'id, name, stage_id, version, content, conventions, tags, scope, forked_from, created_at, updated_at';

function iso(d: Date | null | undefined): string | undefined {
  return d == null ? undefined : d.toISOString();
}

function rowToPromptTemplate(row: PromptTemplateRow): PromptTemplate {
  return {
    id: row.id,
    name: row.name,
    stageId: row.stage_id,
    version: row.version,
    content: row.content,
    ...(row.conventions !== null && row.conventions !== undefined
      ? { conventions: row.conventions }
      : {}),
    scope: row.scope === 'platform' ? 'platform' : 'team',
    ...(row.forked_from !== null ? { forkedFrom: row.forked_from } : {}),
    ...(row.tags !== null ? { tags: row.tags } : {}),
    ...(iso(row.created_at) !== undefined ? { createdAt: iso(row.created_at) } : {}),
    ...(iso(row.updated_at) !== undefined ? { updatedAt: iso(row.updated_at) } : {}),
  };
}

/**
 * Postgres prompt 模板库（真实 DB 持久化，重启不丢）。
 * 用法：`new PostgresPromptLibrary(pool)`（注入 Pool）；或传连接串 / PoolConfig 自建。
 */
export class PostgresPromptLibrary implements PromptLibrary {
  private readonly pool: pg.Pool;
  private readonly ownsPool: boolean;

  constructor(poolOrConfig?: PostgresPromptLibraryOptions) {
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

  /** UPSERT：同 id 覆盖（含版本/内容/标签），与 InMemoryPromptLibrary.save 的 Map.set 语义一致 */
  async save(t: PromptTemplate): Promise<void> {
    await this.pool.query(
      `INSERT INTO prompt_template
         (id, name, stage_id, version, content, conventions, tags, scope, forked_from, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::jsonb,$10,$11)
       ON CONFLICT (id) DO UPDATE SET
         name        = EXCLUDED.name,
         stage_id    = EXCLUDED.stage_id,
         version     = EXCLUDED.version,
         content     = EXCLUDED.content,
         conventions = EXCLUDED.conventions,
         tags        = EXCLUDED.tags,
         scope       = EXCLUDED.scope,
         forked_from = EXCLUDED.forked_from,
         created_at  = EXCLUDED.created_at,
         updated_at  = EXCLUDED.updated_at`,
      [
        t.id,
        t.name,
        t.stageId,
        t.version,
        t.content,
        t.conventions ?? null,
        t.tags !== undefined ? JSON.stringify(t.tags) : null,
        t.scope ?? 'team',
        t.forkedFrom !== undefined ? JSON.stringify(t.forkedFrom) : null,
        t.createdAt ?? null,
        t.updatedAt ?? null,
      ],
    );
  }

  /** 取指定模板；不存在返回 undefined */
  async get(id: string): Promise<PromptTemplate | undefined> {
    const { rows } = await this.pool.query<PromptTemplateRow>(
      `SELECT ${PROMPT_TEMPLATE_COLUMNS} FROM prompt_template WHERE id = $1`,
      [id],
    );
    const row = rows[0];
    return row === undefined ? undefined : rowToPromptTemplate(row);
  }

  /** 按阶段列出（插入序，无排序保证 —— 与接口契约一致：MVP 按插入序） */
  async listByStage(stageId: string): Promise<PromptTemplate[]> {
    const { rows } = await this.pool.query<PromptTemplateRow>(
      `SELECT ${PROMPT_TEMPLATE_COLUMNS} FROM prompt_template WHERE stage_id = $1
        ORDER BY created_at, id`,
      [stageId],
    );
    return rows.map(rowToPromptTemplate);
  }

  /** 列出全部模板 */
  async list(): Promise<PromptTemplate[]> {
    const { rows } = await this.pool.query<PromptTemplateRow>(
      `SELECT ${PROMPT_TEMPLATE_COLUMNS} FROM prompt_template ORDER BY created_at, id`,
    );
    return rows.map(rowToPromptTemplate);
  }

  /** 从已有模板 fork 成 team 版本（语义与 InMemoryPromptLibrary.fork 一致） */
  async fork(sourceId: string, input: ForkPromptInput): Promise<PromptTemplate> {
    const source = await this.get(sourceId);
    if (source === undefined) throw new Error(`fork 来源模板不存在: '${sourceId}'`);
    if (input.id === sourceId) throw new Error(`fork 目标 id 不能与来源相同: '${sourceId}'`);
    if ((await this.get(input.id)) !== undefined) {
      throw new Error(`fork 目标 id 已存在: '${input.id}'（fork 不覆盖已有模板）`);
    }
    const now = new Date().toISOString();
    const forked: PromptTemplate = {
      id: input.id,
      name: input.name ?? `${source.name}（团队）`,
      stageId: source.stageId,
      version: 'v1.0.0', // 新血缘从 v1 起，与平台基线的版本序列脱钩
      content: source.content,
      ...(source.conventions !== undefined ? { conventions: source.conventions } : {}),
      scope: 'team',
      forkedFrom: { id: source.id, version: source.version },
      tags: source.tags ? [...source.tags] : undefined,
      createdAt: now,
      updatedAt: now,
    };
    await this.save(forked);
    return forked;
  }
}
