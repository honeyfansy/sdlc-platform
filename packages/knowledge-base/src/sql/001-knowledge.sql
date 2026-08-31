-- 001-knowledge.sql — 知识库 2 张表（G-01 知识库 + G-21 知识导入，WBS 3.3，DDL 真源）
--
-- 用法：
--   1) 运行时：`ensureKnowledgeSchema(pool)`（src/postgres-knowledge-repository.ts）幂等执行本文件。
--   2) 运维/迁移：psql "$DATABASE_URL" -f packages/knowledge-base/src/sql/001-knowledge.sql
--
-- 设计语义（与 InMemoryKnowledgeLibrary 一致，两层读写规则）：
--   - id 一律 text（应用层生成 UUID 字符串，与 org 域保持一致，不依赖 pgcrypto）。
--   - knowledge_entry：整合内容 = 唯一检索入口（可更新层）。search/searchSemantic 只命中本表；
--     tags 存 jsonb；scope/expires_at 可空（自动标注：作用域 / 过期时间，MVP 仅存储与透传）；
--     created_at/updated_at 为 timestamptz，UPSERT 以 id 覆盖（保留 created_at、刷新 updated_at）。
--   - knowledge_import_item：导入队列（原始记录只读，不参与检索）；status = pending/approved/rejected
--     单向迁移；approveImport 在事务内把 pending（含被驳回后重新批准）条目清洗后转入 knowledge_entry
--     并标记 approved。同 id 重复提交 = 幂等覆盖（与 InMemory submitImport 同语义）。
CREATE TABLE IF NOT EXISTS knowledge_entry (
  id          text             NOT NULL,
  title       text             NOT NULL,
  content     text             NOT NULL,
  type        text             NOT NULL,
  space       text             NOT NULL,
  tags        jsonb            NOT NULL DEFAULT '[]'::jsonb,
  source_ref  text             NOT NULL,
  confidence  double precision NOT NULL,
  scope       text,
  expires_at  timestamptz,
  created_at  timestamptz,
  updated_at  timestamptz,
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_entry_space ON knowledge_entry (space);
CREATE INDEX IF NOT EXISTS idx_knowledge_entry_type  ON knowledge_entry (type);

CREATE TABLE IF NOT EXISTS knowledge_import_item (
  id          text             NOT NULL,
  title       text             NOT NULL,
  content     text             NOT NULL,
  space       text             NOT NULL,
  source      text             NOT NULL,
  confidence  double precision NOT NULL,
  type        text,
  tags        jsonb            NOT NULL DEFAULT '[]'::jsonb,
  imported_at timestamptz,
  status      text             NOT NULL DEFAULT 'pending',
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_import_status ON knowledge_import_item (status);
