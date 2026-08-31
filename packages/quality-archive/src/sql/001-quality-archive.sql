-- 001-quality-archive.sql — M-QA-01 产物质量档案表（append-only，旁路写入）DDL
--
-- 用法：
--   1) 运行时：`ensureQualitySchema(pool)`（src/postgres-quality-archive.ts）幂等执行本文件。
--   2) 运维/迁移：psql "$DATABASE_URL" -f packages/quality-archive/src/sql/001-quality-archive.sql
--
-- 设计语义：
--   - append-only：每次阶段终态（done/blocked/failed）插一行，不 UPDATE、不 DELETE；
--   - 旁路：写入失败只记日志不阻断主流程（与 audit/observability 同风格）；
--   - quality_entry 需求即项目：project_id 即 requirement_id（org 契约「需求即项目」），
--     学习闭环（缺口⑱⑲）按 project_id 聚合评估（evaluateRequirement / listHighPriority）；
--   - 双周汇总（轻量学习闭环输入）：GROUP BY stage_id 聚合 done/blocked/failed + AVG(bhs_score)，
--     suggestions 由 generateQualitySuggestions 纯函数生成（学习对象是规则，不是 AI 自身）；
--   - quality_optimization_decision：人 review 决策日志（approve/reject 都可回溯，append-only 审计）。
CREATE TABLE IF NOT EXISTS quality_entry (
  id           text        NOT NULL,
  project_id   text        NOT NULL,
  stage_id     text        NOT NULL,
  artifact_id  text        NOT NULL,
  trace_id     text        NOT NULL,
  outcome      text        NOT NULL,  -- done / blocked / failed
  bhs_score    integer,               -- 0-100（调用方算好传入，可空）
  failure_code text,
  reason       text,
  tokens       integer,
  retries      integer,
  created_at   timestamptz NOT NULL,  -- 与 ArtifactQualityEntry.timestamp 对齐
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS idx_quality_entry_stage_created
  ON quality_entry (stage_id, created_at);
CREATE INDEX IF NOT EXISTS idx_quality_entry_project_created
  ON quality_entry (project_id, created_at);

-- 人 review 决策日志（submitOptimization 的审计记录，append-only）：
-- at 存 ISO 文本（与 OptimizationDecisionRecord.at 对齐）；created_at 用 DB now() 保证插入序可回溯。
CREATE TABLE IF NOT EXISTS quality_optimization_decision (
  id             text        NOT NULL,
  requirement_id text        NOT NULL,
  decision       text        NOT NULL,  -- approve / reject
  at             text        NOT NULL,
  applied        boolean     NOT NULL,
  written_count  integer     NOT NULL,
  note           text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS idx_quality_optimization_decision_requirement
  ON quality_optimization_decision (requirement_id, created_at);
