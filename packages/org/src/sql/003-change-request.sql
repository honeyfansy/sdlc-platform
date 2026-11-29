-- 003-change-request.sql — 组织同步变更单（身份与权限体系设计 v1，阶段 3）
--
-- 用法：
--   1) 运行时：ensureOrgSchema(pool) 幂等执行（001 → 002 → 003）。
--   2) 运维/迁移：psql "$DATABASE_URL" -f packages/org/src/sql/003-change-request.sql
--
-- 语义：
--   - 连接器检测歧义组织变更（stable id 消失 / 成员转移）后生成变更单。
--   - 页面只做展示与归属确认，判断逻辑全在后台连接器。
--   - 未确认时旧 space 自动归档为只读，不删除、不误授权。

CREATE TABLE IF NOT EXISTS change_request (
  id             text        NOT NULL,
  kind           text        NOT NULL,   -- merge | split | ambiguous
  provider       text        NOT NULL,   -- dingtalk | hr | feishu | oidc
  source_ref     text,                   -- 触发变更的外部 stable id
  disappeared_space_ids jsonb NOT NULL,  -- 消失的 space id 列表（string[]）
  member_moves   jsonb,                  -- 成员去向快照 [{userId, fromSpaceId, toSpaceId}]
  affected_data  jsonb,                  -- 受影响业务数据 [{type, id, spaceId, title?}]
  status         text        NOT NULL DEFAULT 'pending',  -- pending | confirmed | rejected | applied
  resolution     jsonb,                  -- 人工确认结果 {targetSpaceId, operatorId, note, decidedAt}
  created_at     timestamptz NOT NULL,
  updated_at     timestamptz,
  PRIMARY KEY (id)
);
-- 待处理队列
CREATE INDEX IF NOT EXISTS change_request_status_idx ON change_request (status, created_at DESC);
-- 同一外部来源的重复检测（避免每次同步都生成新单）
CREATE INDEX IF NOT EXISTS change_request_source_idx ON change_request (provider, source_ref);
