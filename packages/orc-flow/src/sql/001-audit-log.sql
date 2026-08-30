-- 001-audit-log.sql — M-ORC-01 / 审计日志表（append-only 审计链，真实 DB 接线第四步，N-08 审计要求）
--
-- 用法：
--   1) 运行时：`ensureAuditLogSchema(pool)`（src/postgres-audit-repository.ts）
--      以本文件为唯一 DDL 真源，幂等执行（CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS）。
--   2) 运维/迁移：psql "$DATABASE_URL" -f packages/orc-flow/src/sql/001-audit-log.sql
--
-- 设计语义：
--   - **append-only**：本表只 INSERT（PostgresAuditRepository.append 为纯 INSERT），
--     无 UPDATE/DELETE；一行 = 一条不可变审计事实（谁、在哪个项目/阶段、做了什么动作、
--     裁决/原因/requestId），可追溯不可篡改（治理审计依据）。
--   - id bigserial 单调主键：list 排序用 (timestamp ASC, id ASC)，同毫秒内按写入序稳定。
--   - action 取值（AuditAction）：workflow-start / stage-done / stage-blocked / approve /
--     reject / request-changes / retry-stage / pause / resume。
--   - actor：决策类 = 审查人（decision.reviewer）；引擎系统动作 = 'system'。
--   - request_id 冗余命令幂等键（AT-5），decision/reason 冗余决策内容与原因
--     （approve 的 comment、门禁拦截摘要、重跑/暂停原因），便于直接查询
--     「谁在什么时间因何放行/打回/重跑/暂停」。
--   - timestamp timestamptz：引擎 now()（ISO 字符串），跨实例对齐引擎时钟语义。
--
-- 与 Temporal 的关系：审计链是**人/系统关键动作的事实记录**，与 Temporal 事件历史职责不同
-- （Temporal 事件历史是执行重放依据，本表是治理审计依据；二者对账见 REPORT.md 遗留 TODO）。
CREATE TABLE IF NOT EXISTS audit_log (
  id          bigserial    PRIMARY KEY,
  action      text         NOT NULL,
  actor       text         NOT NULL,
  project_id  text         NOT NULL,
  stage_id    text,
  request_id  text,
  decision    text,
  reason      text,
  timestamp   timestamptz  NOT NULL
);

-- list 过滤/排序索引（projectId → 时间序；stageId → 时间序）
CREATE INDEX IF NOT EXISTS audit_log_project_ts_idx ON audit_log (project_id, timestamp);
CREATE INDEX IF NOT EXISTS audit_log_stage_ts_idx ON audit_log (stage_id, timestamp);
