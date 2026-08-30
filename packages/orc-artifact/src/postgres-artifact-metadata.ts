/**
 * M-ORC-04 — Postgres 产物元数据仓储（ArtifactMetadataStore 的 Postgres 实现，元数据接真实 DB 第二步）。
 *
 * 与 InMemoryArtifactMetadataStore 实现同一 `ArtifactMetadataStore` 接口（签名零改动），
 * 把 ArtifactRef **元数据**持久化到 Postgres 的 `artifact_meta` 表（一行 = 一个 artifactId 的最新记录）：
 * - 主键 artifact_id，set 为 UPSERT 幂等覆盖（ON CONFLICT DO UPDATE，同 artifactId 版本递增后覆盖）；
 * - meta_header 存 jsonb（MetaHeader 序列化），读取时由 pg 自动解析；
 * - type/stage/version/uri/checksum 平铺标量列（查询/索引友好），produced_by 可空。
 *
 * 内容仍走 StorageBackend（FileSystemStorage 已外置文件）—— Claim Check 不变，本类只接元数据。
 *
 * 连接管理（依赖倒置，同 PostgresTemplateRepository）：Pool 由组合根/调用方注入，本类不负责 close；
 * 仅在自建 Pool（连接串 / PoolConfig / DATABASE_URL）时提供 `close()` 供调用方释放。
 *
 * 依赖边界（AT-1）：仅 import @dlc/contracts（type）+ pg + node:*。
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import type { ArtifactRef, MetaHeader } from '@dlc/contracts';
import type { ArtifactMetadataStore } from './artifact-metadata.js';

/** 本地开发默认连接串（密码为本地测试值，仅缺省 DATABASE_URL 时兜底；生产必须用 env 注入） */
const DEFAULT_DATABASE_URL = 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc';

/** 构造入参：注入的 Pool，或连接串 / PoolConfig（此时自建 Pool，DATABASE_URL 优先，缺省走默认连接串） */
export type PostgresArtifactMetadataStoreOptions = pg.Pool | pg.PoolConfig | string;

/**
 * 幂等建表（DDL 真源：src/sql/001-artifact-meta.sql，运行时读取，无第二份拷贝；build 时随包复制到 dist/sql）。
 * 单条多语句执行：pg 的简单查询协议允许一次发送多条语句（无参数绑定）。
 */
export async function ensureArtifactMetaSchema(pool: pg.Pool): Promise<void> {
  const ddl = readFileSync(new URL('./sql/001-artifact-meta.sql', import.meta.url), 'utf8');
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

/** artifact_meta 行（映射 ArtifactRef 字段；produced_by 可空 → undefined 省略） */
interface ArtifactMetaRow {
  artifact_id: string;
  type: string;
  stage: string;
  version: string;
  uri: string;
  checksum: string;
  produced_by: string | null;
  meta_header: unknown;
}

function rowToRef(row: ArtifactMetaRow): ArtifactRef {
  return {
    artifactId: row.artifact_id,
    type: row.type as ArtifactRef['type'], // 本表只写合法 type（契约#2 联合），读回强转
    stage: row.stage,
    version: row.version,
    uri: row.uri,
    checksum: row.checksum,
    ...(row.produced_by != null ? { producedBy: row.produced_by } : {}),
    metaHeader: row.meta_header as MetaHeader, // jsonb 由 pg 自动解析为对象
  };
}

/**
 * Postgres 产物元数据仓储（真实 DB 持久化，重启不丢）。
 * 用法：`new PostgresArtifactMetadataStore(pool)`（注入 Pool）；或传连接串 / PoolConfig 自建。
 */
export class PostgresArtifactMetadataStore implements ArtifactMetadataStore {
  private readonly pool: pg.Pool;
  private readonly ownsPool: boolean;

  constructor(poolOrConfig?: PostgresArtifactMetadataStoreOptions) {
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

  /** UPSERT：同 artifactId 幂等覆盖（版本递增由 ArtifactStoreImpl 计算后传入最新 ref） */
  async set(artifactId: string, ref: ArtifactRef): Promise<void> {
    await this.pool.query(
      `INSERT INTO artifact_meta
         (artifact_id, type, stage, version, uri, checksum, produced_by, meta_header)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
       ON CONFLICT (artifact_id) DO UPDATE SET
         type        = EXCLUDED.type,
         stage       = EXCLUDED.stage,
         version     = EXCLUDED.version,
         uri         = EXCLUDED.uri,
         checksum    = EXCLUDED.checksum,
         produced_by = EXCLUDED.produced_by,
         meta_header = EXCLUDED.meta_header`,
      [
        artifactId,
        ref.type,
        ref.stage,
        ref.version,
        ref.uri,
        ref.checksum,
        ref.producedBy ?? null,
        JSON.stringify(ref.metaHeader),
      ],
    );
  }

  /** 取指定 artifactId 的最新记录；不存在返回 undefined */
  async get(artifactId: string): Promise<ArtifactRef | undefined> {
    const { rows } = await this.pool.query<ArtifactMetaRow>(
      `SELECT artifact_id, type, stage, version, uri, checksum, produced_by, meta_header
       FROM artifact_meta
       WHERE artifact_id = $1`,
      [artifactId],
    );
    const row = rows[0];
    return row === undefined ? undefined : rowToRef(row);
  }

  /** 删除指定 artifactId 的记录；不存在时静默成功（幂等） */
  async delete(artifactId: string): Promise<void> {
    await this.pool.query(`DELETE FROM artifact_meta WHERE artifact_id = $1`, [artifactId]);
  }
}
