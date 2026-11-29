-- 003-policy.sql — 权限服务 3 张表（身份与权限体系设计 v1，阶段 2）
--
-- 用法：
--   1) 运行时：ensureAuthorizeSchema(pool) 幂等执行本文件。
--   2) 运维/迁移：psql "$DATABASE_URL" -f packages/authorize/src/sql/003-policy.sql
--
-- 设计要点：
--   - 权限服务独立 schema 逻辑隔离，物理复用同一 Postgres 实例。
--   - 策略与业务数据 N:M 解耦：策略按规则定义，不随业务数据量增长。
--   - 精确授权（grant）是逃生通道，只存例外，不写入业务数据表。
--   - 审计 append-only，记录判定与授权动作，不可篡改。

-- 策略：判定规则的最小单元
CREATE TABLE IF NOT EXISTS policy (
  id             text        NOT NULL,
  name           text        NOT NULL,
  version        text,
  effect         text        NOT NULL,   -- allow | deny
  actions        jsonb       NOT NULL,   -- string[]
  resource_type  text        NOT NULL,
  match          jsonb       NOT NULL,   -- { type, expression }
  condition      jsonb,                  -- PolicyCondition
  priority       integer,
  effective_from timestamptz,
  effective_to   timestamptz,
  enabled        boolean     NOT NULL DEFAULT true,
  created_at     timestamptz,
  updated_at     timestamptz,
  PRIMARY KEY (id)
);
-- 生效策略扫描（按资源类型 + 启用）
CREATE INDEX IF NOT EXISTS policy_resource_idx ON policy (resource_type, enabled);
-- 版本查询
CREATE INDEX IF NOT EXISTS policy_version_idx ON policy (name, version);

-- 精确授权例外：(资源, 主体) 唯一
CREATE TABLE IF NOT EXISTS grant (
  id          text        NOT NULL,
  resource_id text        NOT NULL,
  subject_id  text        NOT NULL,
  effect      text        NOT NULL,   -- allow | deny
  expires_at  timestamptz,
  created_at  timestamptz,
  PRIMARY KEY (id)
);
CREATE UNIQUE INDEX IF NOT EXISTS grant_uniq ON grant (resource_id, subject_id);
-- 按主体清理（离职/退出时）
CREATE INDEX IF NOT EXISTS grant_subject_idx ON grant (subject_id);
-- 到期清理
CREATE INDEX IF NOT EXISTS grant_expires_idx ON grant (expires_at) WHERE expires_at IS NOT NULL;

-- 判定与授权审计（append-only）
CREATE TABLE IF NOT EXISTS authz_audit (
  id             text        NOT NULL,
  subject_id     text        NOT NULL,
  action         text        NOT NULL,
  resource_type  text        NOT NULL,
  resource_id    text        NOT NULL,
  decision       text        NOT NULL,   -- allow | deny
  reason         text        NOT NULL,
  matched_policy text,
  kind           text        NOT NULL,   -- decision | delegate | grant-change
  detail         jsonb,                  -- 上下文摘要（不含敏感原值）
  created_at     timestamptz NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS authz_audit_subject_idx ON authz_audit (subject_id, created_at DESC);
CREATE INDEX IF NOT EXISTS authz_audit_resource_idx ON authz_audit (resource_type, resource_id);
CREATE INDEX IF NOT EXISTS authz_audit_kind_idx ON authz_audit (kind, created_at DESC);
