-- 001-project-snapshot.sql — M-ORC-01 / 项目 pipeline 状态快照表（读模型外置第三步）
--
-- 用法：
--   1) 运行时：`ensureProjectSnapshotSchema(pool)`（src/postgres-pipeline-state-store.ts）
--      以本文件为唯一 DDL 真源，幂等执行（CREATE TABLE IF NOT EXISTS）。
--   2) 运维/迁移：psql "$DATABASE_URL" -f packages/orc-flow/src/sql/001-project-snapshot.sql
--
-- 设计语义：
--   - 主键 project_id：一行 = 一个项目**最新**的 PipelineJson 快照（控制面读模型）。
--   - template_ref_id / template_version 为 TemplateRef 平铺标量列（查询/索引友好，
--     冗余存自 pipeline.templateRef，查询「哪些项目用哪个模板」免解 jsonb）。
--   - pipeline 存 jsonb：整个 PipelineJson（projectId + templateRef + stages: Record<stageId, StageState>，
--     含 artifacts/gateReport/failure/basedOn/l3BlockStreak 嵌套），由仓储序列化/反序列化
--     （JSON.stringify / pg 自动解析 jsonb），深层结构完整往返。
--   - updated_at timestamptz：最近一次落态时间（引擎 now()，ISO 字符串，非 DB 默认值，
--     便于跨实例对齐引擎时钟语义）。
--   - UPSERT：PostgresPipelineStateStore.save 用 INSERT ... ON CONFLICT (project_id) DO UPDATE
--     幂等覆盖（pipeline 整个 JSONB 覆盖，行数不增）。
--
-- 与 Temporal 的关系：本表是**读模型投影**（api 重启后 Dashboard 仍能读到状态），
-- 不是执行源；断点续跑语义仍由 Temporal durable execution 兜底（见 REPORT.md）。
CREATE TABLE IF NOT EXISTS project_snapshot (
  project_id        text        NOT NULL,
  template_ref_id   text        NOT NULL,
  template_version  text        NOT NULL,
  pipeline          jsonb       NOT NULL,
  updated_at        timestamptz NOT NULL,
  PRIMARY KEY (project_id)
);
