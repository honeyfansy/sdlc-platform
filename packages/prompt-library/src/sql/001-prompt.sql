-- 001-prompt.sql — G-08 / WBS 3.6 prompt 模板库表（DDL 真源）
--
-- 用法：
--   1) 运行时：`ensurePromptSchema(pool)`（src/postgres-prompt-library.ts）幂等执行本文件。
--   2) 运维/迁移：psql "$DATABASE_URL" -f packages/prompt-library/src/sql/001-prompt.sql
--
-- 设计语义：
--   - 与 PromptLibrary 接口（src/index.ts）对齐：save 为按 id 的 UPSERT（同 id 覆盖含版本/内容/标签，
--     与 InMemoryPromptLibrary 的 Map.set 语义一致），不按 (id, version) 分行；
--   - stage_id 对应 StageConfig.stageKey（requirement / architecture / develop / test / document），按阶段列出；
--   - version 语义化（如 v1.0.0）：同 id 演进留痕（升级影响评估按 id + stageId 关联的引用清单评估变更影响）；
--   - tags 存 jsonb（string[]，可空）；created_at / updated_at 为调用方传入的 ISO 时间（timestamptz）。
CREATE TABLE IF NOT EXISTS prompt_template (
  id         text        NOT NULL,
  name       text        NOT NULL,
  stage_id   text        NOT NULL,
  version    text        NOT NULL,
  content    text        NOT NULL,
  tags       jsonb,
  created_at timestamptz,
  updated_at timestamptz,
  PRIMARY KEY (id)
);
-- ADR-014 D2：归属层与 fork 来源（老库幂等补列；缺省 team 兼容历史数据）
ALTER TABLE prompt_template
  ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'team';
ALTER TABLE prompt_template
  ADD COLUMN IF NOT EXISTS forked_from jsonb;
CREATE INDEX IF NOT EXISTS idx_prompt_template_stage
  ON prompt_template (stage_id);

-- ADR-014 D3-1：团队约定（映射 promptPack.teamConventions；可空）
ALTER TABLE prompt_template
  ADD COLUMN IF NOT EXISTS conventions text;
