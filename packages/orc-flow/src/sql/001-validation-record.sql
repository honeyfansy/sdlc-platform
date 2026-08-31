-- 001-validation-record.sql — M-ORC-01 / 校验历史表（缺口⑤：append-only 校验留痕，Phase 1 去内存化）
--
-- 用法：
--   1) 运行时：`ensureValidationHistorySchema(pool)`（src/postgres-validation-history.ts）
--      以本文件为唯一 DDL 真源，幂等执行（CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS）。
--   2) 运维/迁移：psql "$DATABASE_URL" -f packages/orc-flow/src/sql/001-validation-record.sql
--
-- 设计语义：
--   - **append-only**：PostgresValidationHistory.append 只 INSERT（无 UPDATE/DELETE API）；
--     ON CONFLICT (id) DO UPDATE 仅兜底「同 id 幂等覆盖」——与 InMemoryValidationHistory
--     的 Map.set 语义一致（引擎 id 为 vh-<seq> 进程内单调，单进程内不会冲突；多 api 实例
--     各自从 vh-000001 起算可能撞 id，此时最后写入者胜，旁路不报错）。
--   - 与 audit_log 职责不同（见 validation-history.ts 文件头）：本表是**质量校验结论**
--     （门禁 block/pass/flag、transitionStage post hook 自检），是「哪次不通过、原因是什么」
--     的查询入口（Level 2 Traceability 指标）；audit_log 是治理审计事实。
--   - id：引擎生成（vh-<seq>）；project_id = 需求 ID（按需求查询的主键）；
--     trace_id 与观测 TraceEvent 对齐（32 位十六进制）。
--   - violations text[]：违规明细（pass = 空数组）。
--   - timestamp timestamptz：引擎 now()（ISO 字符串），跨实例对齐引擎时钟语义。
--   - seq bigserial：写入序（列表排序 tie-break，同时间戳按写入序倒序 = 新→旧语义）。
CREATE TABLE IF NOT EXISTS validation_record (
  seq              bigserial,
  id               text        NOT NULL,
  project_id       text        NOT NULL,
  stage_id         text        NOT NULL,
  trace_id         text        NOT NULL,
  outcome          text        NOT NULL,  -- pass / block / flag
  violations       text[]      NOT NULL DEFAULT '{}',
  decided_by       text        NOT NULL,  -- l1 / l2 / l3 / human / hook / system
  timestamp        timestamptz NOT NULL,
  artifact_version text,
  PRIMARY KEY (id)
);

-- list 过滤/排序索引（projectId → 时间序；stageId → 时间序）
CREATE INDEX IF NOT EXISTS validation_record_project_ts_idx
  ON validation_record (project_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS validation_record_stage_ts_idx
  ON validation_record (stage_id, timestamp DESC);
