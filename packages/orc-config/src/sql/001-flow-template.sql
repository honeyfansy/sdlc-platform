-- 001-flow-template.sql — M-ORC-05 / F-1004 版本化流程模板表（配置即数据外置第一步）
--
-- 用法：
--   1) 运行时：`ensureFlowTemplateSchema(pool)`（src/postgres-template-repository.ts）
--      以本文件为唯一 DDL 真源，幂等执行（CREATE TABLE IF NOT EXISTS）。
--   2) 运维/迁移：psql "$DATABASE_URL" -f packages/orc-config/src/sql/001-flow-template.sql
--
-- 设计语义：
--   - 主键 (id, version)：一个模板 id 的多版本行（F-1004 版本化，旧 active 转 superseded）。
--   - nodes 存 jsonb：FlowTemplate.nodes（StageNode[]，含 dependsOn/config.gates 等嵌套结构），
--     由仓储序列化/反序列化（JSON.stringify / pg 自动解析 jsonb）。
--   - changelog/created_at/updated_at 可空，对应 FlowTemplate.changelog?/createdAt?/updatedAt?（ISO 字符串）。
--   - UPSERT：PostgresTemplateRepository.save 用 INSERT ... ON CONFLICT (id, version) DO UPDATE 幂等覆盖。
CREATE TABLE IF NOT EXISTS flow_template (
  id         text        NOT NULL,
  version    text        NOT NULL,
  name       text        NOT NULL,
  scope      text        NOT NULL,
  status     text        NOT NULL,
  nodes      jsonb       NOT NULL,
  changelog  text,
  created_at timestamptz,
  updated_at timestamptz,
  PRIMARY KEY (id, version)
);
