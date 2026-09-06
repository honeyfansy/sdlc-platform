/**
 * @dlc/knowledge-base — Postgres 仓储（真实持久化，重启不丢，WBS #4）。
 *
 * 与 InMemory 实现同一 KnowledgeLibrary 接口（签名零改动）。连接管理（依赖倒置）：
 * Pool 由组合根注入，仅在自建 Pool（连接串 / PoolConfig / DATABASE_URL）时提供 close()。
 * 依赖边界（AT-1）：仅 import pg + node:* + 本包 util/semantic（不依赖任何 orc-* 包）。
 *
 * 两张表（src/sql/001-knowledge.sql 为 DDL 真源，ensureKnowledgeSchema 幂等执行）：
 *  - knowledge_entry       整合内容（唯一检索入口）：UPSERT / search / searchSemantic 命中；
 *  - knowledge_import_item 导入队列（原始记录只读）：pending → approved/rejected 状态迁移。
 *
 * 与 InMemory 的行为对齐点：
 *  - search() 关键词 = ILIKE 子串（大小写不敏感，等价 InMemory 的 includes）；
 *  - searchSemantic() 全量加载后复用 rankSemantic 内存排序（MVP 本地近似，不引向量库）；
 *  - writeBack 三语义 / approveImport 清洗 + 状态迁移 / sampleAudit 确定性抽检均与 InMemory 同语义。
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { rankSemantic } from './semantic.js';
import { DEFAULT_CONFIDENCE, cleanProjectSpecific, now, stableHash, unionTags, uuid } from './util.js';
import type {
  KnowledgeEntry,
  KnowledgeImportItem,
  KnowledgeLibrary,
  KnowledgeListFilter,
  KnowledgeWriteBack,
} from './index.js';

const DEFAULT_DATABASE_URL = 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc';

/** 构造入参：注入的 Pool，或连接串 / PoolConfig（此时自建 Pool）。 */
export type PostgresKnowledgeLibraryOptions = pg.Pool | pg.PoolConfig | string;

/** 幂等建表（DDL 真源：src/sql/001-knowledge.sql）。 */
export async function ensureKnowledgeSchema(pool: pg.Pool): Promise<void> {
  const ddl = readFileSync(new URL('./sql/001-knowledge.sql', import.meta.url), 'utf8');
  await pool.query(ddl);
}

function isPgPool(value: unknown): value is pg.Pool {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as pg.Pool).query === 'function' &&
    typeof (value as pg.Pool).end === 'function'
  );
}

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

function iso(d: Date | null | undefined): string | undefined {
  return d == null ? undefined : d.toISOString();
}

// ===========================================================================
// knowledge_entry（整合内容 = 唯一检索入口）
// ===========================================================================

interface KnowledgeEntryRow {
  id: string;
  title: string;
  content: string;
  type: string;
  space: string;
  tags: string[];
  source_ref: string;
  confidence: number;
  scope: string | null;
  expires_at: Date | null;
  created_at: Date | null;
  updated_at: Date | null;
}

const ENTRY_COLUMNS =
  'id, title, content, type, space, tags, source_ref, confidence, scope, expires_at, created_at, updated_at';

function rowToEntry(row: KnowledgeEntryRow): KnowledgeEntry {
  return {
    id: row.id,
    title: row.title,
    content: row.content,
    type: row.type,
    space: row.space,
    tags: row.tags,
    sourceRef: row.source_ref,
    confidence: row.confidence,
    ...(row.scope != null ? { scope: row.scope } : {}),
    ...(iso(row.expires_at) !== undefined ? { expiresAt: iso(row.expires_at) } : {}),
    createdAt: iso(row.created_at) ?? '',
    updatedAt: iso(row.updated_at) ?? '',
  };
}

// ===========================================================================
// knowledge_import_item（导入队列：原始记录只读）
// ===========================================================================

interface KnowledgeImportItemRow {
  id: string;
  title: string;
  content: string;
  space: string;
  source: string;
  confidence: number;
  type: string | null;
  tags: string[];
  imported_at: Date | null;
  status: KnowledgeImportItem['status'] | null;
}

function rowToImportItem(row: KnowledgeImportItemRow): KnowledgeImportItem {
  return {
    id: row.id,
    title: row.title,
    content: row.content,
    space: row.space,
    source: row.source,
    confidence: row.confidence,
    ...(row.type != null ? { type: row.type } : {}),
    ...(row.tags.length > 0 ? { tags: row.tags } : {}),
    ...(iso(row.imported_at) !== undefined ? { importedAt: iso(row.imported_at) } : {}),
    ...(row.status != null ? { status: row.status } : {}),
  };
}

// ===========================================================================
// PostgresKnowledgeLibrary（实现 KnowledgeLibrary 接口）
// ===========================================================================

export class PostgresKnowledgeLibrary implements KnowledgeLibrary {
  private readonly pool: pg.Pool;
  private readonly ownsPool: boolean;

  constructor(poolOrConfig?: PostgresKnowledgeLibraryOptions) {
    if (isPgPool(poolOrConfig)) {
      this.pool = poolOrConfig;
      this.ownsPool = false;
    } else {
      const connectionString = resolveConnectionString(poolOrConfig);
      const config: pg.PoolConfig =
        typeof poolOrConfig === 'object' && poolOrConfig !== null
          ? { ...poolOrConfig, connectionString }
          : { connectionString };
      this.pool = new pg.Pool(config);
      this.ownsPool = true;
    }
  }

  async save(entry: KnowledgeEntry): Promise<KnowledgeEntry> {
    const t = now();
    const saved: KnowledgeEntry = {
      ...entry,
      tags: [...entry.tags],
      createdAt: entry.createdAt ?? t,
      updatedAt: entry.updatedAt ?? t,
    };
    await this.pool.query(
      `INSERT INTO knowledge_entry
         (id, title, content, type, space, tags, source_ref, confidence, scope, expires_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (id) DO UPDATE SET
         title      = EXCLUDED.title,
         content    = EXCLUDED.content,
         type       = EXCLUDED.type,
         space      = EXCLUDED.space,
         tags       = EXCLUDED.tags,
         source_ref = EXCLUDED.source_ref,
         confidence = EXCLUDED.confidence,
         scope      = EXCLUDED.scope,
         expires_at = EXCLUDED.expires_at,
         updated_at = EXCLUDED.updated_at`,
      [
        saved.id,
        saved.title,
        saved.content,
        saved.type,
        saved.space,
        JSON.stringify(saved.tags),
        saved.sourceRef,
        saved.confidence,
        saved.scope ?? null,
        saved.expiresAt ?? null,
        saved.createdAt,
        saved.updatedAt,
      ],
    );
    return saved;
  }

  async get(id: string): Promise<KnowledgeEntry | undefined> {
    const { rows } = await this.pool.query<KnowledgeEntryRow>(
      `SELECT ${ENTRY_COLUMNS} FROM knowledge_entry WHERE id = $1`,
      [id],
    );
    return rows[0] === undefined ? undefined : rowToEntry(rows[0]);
  }

  async list(filter: KnowledgeListFilter = {}): Promise<KnowledgeEntry[]> {
    const { where, params } = this.where(filter);
    let sql = `SELECT ${ENTRY_COLUMNS} FROM knowledge_entry ${where} ORDER BY created_at ASC, id ASC`;
    if (filter.limit !== undefined) {
      params.push(filter.limit);
      sql += ` LIMIT $${params.length}`;
    }
    if (filter.offset !== undefined) {
      params.push(filter.offset);
      sql += ` OFFSET $${params.length}`;
    }
    const { rows } = await this.pool.query<KnowledgeEntryRow>(sql, params);
    return rows.map(rowToEntry);
  }

  async count(filter: KnowledgeListFilter = {}): Promise<number> {
    const { where, params } = this.where(filter);
    const { rows } = await this.pool.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM knowledge_entry ${where}`,
      params,
    );
    return Number(rows[0]?.n ?? 0);
  }

  private where(filter: KnowledgeListFilter): { where: string; params: unknown[] } {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.space !== undefined) {
      params.push(filter.space);
      clauses.push(`space = $${params.length}`);
    }
    if (filter.type !== undefined) {
      params.push(filter.type);
      clauses.push(`type = $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return { where, params };
  }

  async search(query: string): Promise<KnowledgeEntry[]> {
    const q = query.trim();
    if (q === '') return [];
    // 关键词 = ILIKE 子串（大小写不敏感，等价 InMemory 的 includes 于 title/content/tags）
    const { rows } = await this.pool.query<KnowledgeEntryRow>(
      `SELECT ${ENTRY_COLUMNS} FROM knowledge_entry
       WHERE title ILIKE $1 OR content ILIKE $1 OR tags::text ILIKE $1
       ORDER BY created_at ASC, id ASC`,
      [`%${q}%`],
    );
    return rows.map(rowToEntry);
  }

  async searchSemantic(query: string): Promise<KnowledgeEntry[]> {
    // MVP 本地确定性语义近似（与 InMemory 共用 rankSemantic，见 semantic.ts）；
    // 全量加载后在内存排序 —— 真实 embedding / 向量检索（接向量库）留集成阶段。
    const all = await this.list();
    return rankSemantic(query, all);
  }

  async writeBack(w: KnowledgeWriteBack): Promise<KnowledgeEntry> {
    if (w.action === 'add') return this.writeBackAdd(w);
    if (w.action === 'update') return this.writeBackUpdate(w);
    return this.writeBackMerge(w);
  }

  async importQueue(): Promise<KnowledgeImportItem[]> {
    const { rows } = await this.pool.query<KnowledgeImportItemRow>(
      `SELECT id, title, content, space, source, confidence, type, tags, imported_at, status
       FROM knowledge_import_item
       WHERE status NOT IN ('approved','rejected')
       ORDER BY imported_at ASC, id ASC`,
    );
    return rows.map(rowToImportItem);
  }

  async submitImport(items: KnowledgeImportItem[]): Promise<string[]> {
    const t = now();
    const ids: string[] = [];
    for (const item of items) {
      if (item.id.trim() === '') {
        throw new Error('导入项 id 不能为空');
      }
      // 同 id 幂等覆盖（与 InMemory submitImport 同语义：status 重置为 pending）
      await this.pool.query(
        `INSERT INTO knowledge_import_item
           (id, title, content, space, source, confidence, type, tags, imported_at, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10)
         ON CONFLICT (id) DO UPDATE SET
           title       = EXCLUDED.title,
           content     = EXCLUDED.content,
           space       = EXCLUDED.space,
           source      = EXCLUDED.source,
           confidence  = EXCLUDED.confidence,
           type        = EXCLUDED.type,
           tags        = EXCLUDED.tags,
           imported_at = EXCLUDED.imported_at,
           status      = EXCLUDED.status`,
        [
          item.id,
          item.title,
          item.content,
          item.space,
          item.source,
          item.confidence,
          item.type ?? null,
          JSON.stringify(item.tags ?? []),
          item.importedAt ?? t,
          'pending',
        ],
      );
      ids.push(item.id);
    }
    return ids;
  }

  async approveImport(ids: string[]): Promise<KnowledgeEntry[]> {
    if (ids.length === 0) return [];
    // 事务：锁定待批项（含被驳回后重新批准，与 InMemory 同语义）→ 清洗 + 入库 → 标记 approved
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<KnowledgeImportItemRow>(
        `SELECT id, title, content, space, source, confidence, type, tags, imported_at, status
         FROM knowledge_import_item
         WHERE id = ANY($1::text[]) AND status <> 'approved'
         FOR UPDATE`,
        [ids],
      );
      const approved: KnowledgeEntry[] = [];
      for (const row of rows) {
        const t = now();
        const entry: KnowledgeEntry = {
          id: uuid(),
          title: row.title,
          // 清洗（去「项目特定信息」）在人工 Gate 批准入库前执行（与 InMemory 同规则）
          content: cleanProjectSpecific(row.content),
          type: row.type ?? 'general',
          space: row.space,
          tags: row.tags,
          sourceRef: row.source,
          confidence: row.confidence,
          createdAt: t,
          updatedAt: t,
        };
        await client.query(
          `INSERT INTO knowledge_entry
             (id, title, content, type, space, tags, source_ref, confidence, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10)`,
          [
            entry.id,
            entry.title,
            entry.content,
            entry.type,
            entry.space,
            JSON.stringify(entry.tags),
            entry.sourceRef,
            entry.confidence,
            t,
            t,
          ],
        );
        await client.query(`UPDATE knowledge_import_item SET status = 'approved' WHERE id = $1`, [
          row.id,
        ]);
        approved.push(entry);
      }
      await client.query('COMMIT');
      return approved;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** 配额导入 + 抽检：按 id 哈希确定性取样（默认 10%），与 InMemory 同实现。 */
  async sampleAudit(rate = 0.1): Promise<KnowledgeImportItem[]> {
    const pending = await this.importQueue();
    if (pending.length === 0 || rate <= 0) return [];
    if (rate >= 1) return pending;
    const threshold = Math.round(rate * 100);
    return pending.filter((item) => stableHash(item.id) % 100 < threshold);
  }

  async close(): Promise<void> {
    if (this.ownsPool) {
      await this.pool.end();
    }
  }

  // =========================================================================
  // 写回三语义实现（私有；永不物理删除，只走覆盖更新 + updatedAt）
  // =========================================================================

  private async writeBackAdd(w: KnowledgeWriteBack): Promise<KnowledgeEntry> {
    const t = now();
    const entry: KnowledgeEntry = {
      id: uuid(),
      title: w.title,
      content: w.content,
      type: w.type ?? 'general',
      space: w.space,
      tags: w.tags ? [...w.tags] : [],
      sourceRef: w.sourceRef,
      confidence: w.confidence ?? DEFAULT_CONFIDENCE,
      ...(w.scope !== undefined ? { scope: w.scope } : {}),
      ...(w.expiresAt !== undefined ? { expiresAt: w.expiresAt } : {}),
      createdAt: t,
      updatedAt: t,
    };
    await this.pool.query(
      `INSERT INTO knowledge_entry
         (id, title, content, type, space, tags, source_ref, confidence, scope, expires_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12)`,
      [
        entry.id,
        entry.title,
        entry.content,
        entry.type,
        entry.space,
        JSON.stringify(entry.tags),
        entry.sourceRef,
        entry.confidence,
        entry.scope ?? null,
        entry.expiresAt ?? null,
        t,
        t,
      ],
    );
    return entry;
  }

  private async writeBackUpdate(w: KnowledgeWriteBack): Promise<KnowledgeEntry> {
    const id = w.entryId;
    if (id === undefined || id.trim() === '') {
      throw new Error('writeBack update 需要 entryId');
    }
    const existing = await this.get(id);
    if (existing === undefined) {
      throw new Error(`知识条目不存在: ${id}`);
    }
    const t = now();
    const updated: KnowledgeEntry = {
      ...existing,
      title: w.title,
      content: w.content,
      space: w.space,
      sourceRef: w.sourceRef,
      type: w.type ?? existing.type,
      tags: w.tags ? [...w.tags] : [...existing.tags],
      confidence: w.confidence ?? existing.confidence,
      ...(w.scope !== undefined ? { scope: w.scope } : {}),
      ...(w.expiresAt !== undefined ? { expiresAt: w.expiresAt } : {}),
      updatedAt: t,
    };
    await this.pool.query(
      `UPDATE knowledge_entry
          SET title = $2, content = $3, space = $4, source_ref = $5, type = $6,
              tags = $7::jsonb, confidence = $8, scope = $9, expires_at = $10, updated_at = $11
        WHERE id = $1`,
      [
        id,
        updated.title,
        updated.content,
        updated.space,
        updated.sourceRef,
        updated.type,
        JSON.stringify(updated.tags),
        updated.confidence,
        updated.scope ?? null,
        updated.expiresAt ?? null,
        t,
      ],
    );
    return updated;
  }

  private async writeBackMerge(w: KnowledgeWriteBack): Promise<KnowledgeEntry> {
    const { rows } = await this.pool.query<KnowledgeEntryRow>(
      `SELECT ${ENTRY_COLUMNS} FROM knowledge_entry
       WHERE title = $1 AND space = $2
       ORDER BY created_at ASC, id ASC
       LIMIT 1`,
      [w.title, w.space],
    );
    const existing = rows[0] === undefined ? undefined : rowToEntry(rows[0]);
    // 同 title+space 不存在 → 按 add 语义新增（与 InMemory 一致）
    if (existing === undefined) return this.writeBackAdd(w);
    const t = now();
    const merged: KnowledgeEntry = {
      ...existing,
      content: w.content,
      // 合并保留原来源引用（来源不因合并而丢）；原为空时用新来源
      sourceRef: existing.sourceRef || w.sourceRef,
      type: w.type ?? existing.type,
      tags: unionTags(existing.tags, w.tags),
      confidence: w.confidence ?? existing.confidence,
      ...(w.scope !== undefined ? { scope: w.scope } : {}),
      ...(w.expiresAt !== undefined ? { expiresAt: w.expiresAt } : {}),
      updatedAt: t,
    };
    await this.pool.query(
      `UPDATE knowledge_entry
          SET content = $2, type = $3, tags = $4::jsonb, confidence = $5,
              scope = $6, expires_at = $7, updated_at = $8
        WHERE id = $1`,
      [
        merged.id,
        merged.content,
        merged.type,
        JSON.stringify(merged.tags),
        merged.confidence,
        merged.scope ?? null,
        merged.expiresAt ?? null,
        t,
      ],
    );
    return merged;
  }
}
