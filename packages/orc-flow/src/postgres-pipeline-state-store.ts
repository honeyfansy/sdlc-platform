/**
 * M-ORC-01 — Postgres pipeline 状态快照仓储（PipelineStateStore 的 Postgres 实现，读模型外置第三步）。
 *
 * 与 InMemoryPipelineStateStore 实现同一 `PipelineStateStore` 接口（签名零改动），
 * 把 PipelineJson 快照持久化到 Postgres 的 `project_snapshot` 表（一行 = 一个项目的最新快照）：
 * - 主键 project_id，save 为 UPSERT 幂等覆盖（ON CONFLICT (project_id) DO UPDATE，pipeline 整个 JSONB 覆盖）；
 * - template_ref_id / template_version 为 TemplateRef 平铺标量列，pipeline 存 jsonb（深层结构完整往返）；
 * - updated_at 记引擎时钟（ISO 字符串 → timestamptz）。
 *
 * 定位：读模型投影（api 重启后 Dashboard 仍能读到状态），不是执行源——
 * 断点续跑语义仍归 Temporal durable execution（本包不替代）。
 *
 * 连接管理（依赖倒置，同 PostgresTemplateRepository / PostgresArtifactMetadataStore）：
 * Pool 由组合根/调用方注入，本类不负责 close；仅在自建 Pool（连接串 / PoolConfig / DATABASE_URL）
 * 时提供 `close()` 供调用方释放。
 *
 * 依赖边界（AT-1）：仅 import @dlc/contracts（type）+ pg + node:*。
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import type { PipelineJson } from '@dlc/contracts';
import type { PipelineStateStore } from './pipeline-state-store.js';

/** 本地开发默认连接串（密码为本地测试值，仅缺省 DATABASE_URL 时兜底；生产必须用 env 注入） */
const DEFAULT_DATABASE_URL = 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc';

/** 构造入参：注入的 Pool，或连接串 / PoolConfig（此时自建 Pool，DATABASE_URL 优先，缺省走默认连接串） */
export type PostgresPipelineStateStoreOptions = pg.Pool | pg.PoolConfig | string;

/**
 * 幂等建表（DDL 真源：src/sql/001-project-snapshot.sql，运行时读取，无第二份拷贝；build 时随包复制到 dist/sql）。
 * 单条多语句执行：pg 的简单查询协议允许一次发送多条语句（无参数绑定）。
 */
export async function ensureProjectSnapshotSchema(pool: pg.Pool): Promise<void> {
  const ddl = readFileSync(new URL('./sql/001-project-snapshot.sql', import.meta.url), 'utf8');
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

/** project_snapshot 行（pipeline jsonb 由 pg 自动解析为对象） */
interface ProjectSnapshotRow {
  project_id: string;
  template_ref_id: string;
  template_version: string;
  pipeline: unknown;
  updated_at: Date;
}

/**
 * Postgres 状态快照仓储（真实 DB 持久化，api 重启后控制面仍可读）。
 * 用法：`new PostgresPipelineStateStore(pool)`（注入 Pool）；或传连接串 / PoolConfig 自建。
 */
export class PostgresPipelineStateStore implements PipelineStateStore {
  private readonly pool: pg.Pool;
  private readonly ownsPool: boolean;

  constructor(poolOrConfig?: PostgresPipelineStateStoreOptions) {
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

  /** UPSERT：同 projectId 幂等覆盖（pipeline 整个 JSONB 覆盖，行数不增） */
  async save(projectId: string, pipeline: PipelineJson): Promise<void> {
    await this.pool.query(
      `INSERT INTO project_snapshot
         (project_id, template_ref_id, template_version, pipeline, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::timestamptz)
       ON CONFLICT (project_id) DO UPDATE SET
         template_ref_id  = EXCLUDED.template_ref_id,
         template_version = EXCLUDED.template_version,
         pipeline         = EXCLUDED.pipeline,
         updated_at       = EXCLUDED.updated_at`,
      [
        projectId,
        pipeline.templateRef.id,
        pipeline.templateRef.version,
        JSON.stringify(pipeline),
        // 快照时间戳 = 最近一次状态变更（StageState.updatedAt 是状态机时钟 now()），
        // 跨实例对齐引擎时钟语义（DB now() 与引擎时钟无关，不采用）。
        latestStageUpdatedAt(pipeline),
      ],
    );
  }

  /** 取某项目最新快照；不存在返回 undefined */
  async load(projectId: string): Promise<PipelineJson | undefined> {
    const { rows } = await this.pool.query<ProjectSnapshotRow>(
      `SELECT project_id, template_ref_id, template_version, pipeline, updated_at
       FROM project_snapshot
       WHERE project_id = $1`,
      [projectId],
    );
    const row = rows[0];
    return row === undefined ? undefined : (row.pipeline as PipelineJson);
  }

  /** 列出已持久化快照的项目 id（顺序无保证） */
  async list(): Promise<string[]> {
    const { rows } = await this.pool.query<{ project_id: string }>(
      `SELECT project_id FROM project_snapshot`,
    );
    return rows.map((row) => row.project_id);
  }
}

/** 快照时间戳：取所有阶段 updatedAt 的最大值（最近一次落态）；无阶段时兜底当前 ISO 时间 */
function latestStageUpdatedAt(pipeline: PipelineJson): string {
  let latest = '';
  for (const state of Object.values(pipeline.stages)) {
    if (state.updatedAt > latest) latest = state.updatedAt;
  }
  return latest === '' ? new Date().toISOString() : latest;
}
