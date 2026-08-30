-- 001-artifact-meta.sql — M-ORC-04 / 产物元数据表（ArtifactStore 元数据接 Postgres，真实 DB 接线第二步）
--
-- 用法：
--   1) 运行时：`ensureArtifactMetaSchema(pool)`（src/postgres-artifact-metadata.ts）
--      以本文件为唯一 DDL 真源，幂等执行（CREATE TABLE IF NOT EXISTS）。
--   2) 运维/迁移：psql "$DATABASE_URL" -f packages/orc-artifact/src/sql/001-artifact-meta.sql
--
-- 设计语义：
--   - 主键 artifact_id：一行 = 一个 artifactId 的**最新** ArtifactRef（版本化链由 Store 语义保证，
--     历史版本内容键保留在 StorageBackend，本表只存最新记录，同 head 语义）。
--   - type/stage/version/uri/checksum 为 ArtifactRef 平铺标量列（查询/索引友好）；
--     produced_by 可空（ArtifactRef.producedBy?）。
--   - meta_header 存 jsonb：MetaHeader（type/stage/generated_at/contractVersion/based_on 嵌套），
--     由仓储序列化/反序列化（JSON.stringify / pg 自动解析 jsonb），深层结构完整往返。
--   - UPSERT：PostgresArtifactMetadataStore.set 用 INSERT ... ON CONFLICT (artifact_id) DO UPDATE
--     幂等覆盖（同 artifactId 内容变化 → 版本递增后覆盖最新行）。
CREATE TABLE IF NOT EXISTS artifact_meta (
  artifact_id  text   NOT NULL,
  type         text   NOT NULL,
  stage        text   NOT NULL,
  version      text   NOT NULL,
  uri          text   NOT NULL,
  checksum     text   NOT NULL,
  produced_by  text,
  meta_header  jsonb  NOT NULL,
  PRIMARY KEY (artifact_id)
);
