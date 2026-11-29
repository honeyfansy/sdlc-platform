-- 002-identity-space.sql — 身份与空间域 3 张表（身份与权限体系设计 v1，阶段 1）
--
-- 用法：
--   1) 运行时：ensureOrgSchema(pool) 幂等执行本文件（在 001-org.sql 之后）。
--   2) 运维/迁移：psql "$DATABASE_URL" -f packages/org/src/sql/002-identity-space.sql
--
-- 设计要点：
--   - id 一律 text（应用层生成 UUID 字符串），与既有表一致，不依赖 pgcrypto。
--   - 不加物理外键，沿用 001-org.sql 的应用层约束风格；避免 Postgres/InMemory 双实现行为分歧。
--   - 所有关联只存不可变 id；space.name 单份存储，改名只更新本表一行。
--   - 审计快照存空间当时的名称，见 design 文档 §5.3。

-- 协作空间：实体组织 / 项目 / 虚拟组织三类共用
CREATE TABLE IF NOT EXISTS space (
  id           text        NOT NULL,
  name         text        NOT NULL,
  type         text        NOT NULL,   -- org | project | virtual
  owner_id     text,                   -- 空间负责人（user id）
  source_ref   text,                   -- 外部组织 stable id（实体组织 space 用）
  status       text        NOT NULL DEFAULT 'active',  -- active | archived
  created_at   timestamptz,
  updated_at   timestamptz,
  PRIMARY KEY (id)
);
-- 外部 stable id 唯一（可空：项目/虚拟组织无外部来源）
CREATE UNIQUE INDEX IF NOT EXISTS space_source_ref_uniq
  ON space (source_ref) WHERE source_ref IS NOT NULL;
-- 按类型/状态过滤（实体组织同步、归档空间查询）
CREATE INDEX IF NOT EXISTS space_type_status_idx ON space (type, status);

-- 成员关系：主体与 space 的关联，含角色与来源
CREATE TABLE IF NOT EXISTS membership (
  id          text        NOT NULL,
  user_id     text        NOT NULL,
  space_id    text        NOT NULL,
  role        text        NOT NULL,   -- owner | manager | member | approver
  source      text        NOT NULL,   -- hr_sync | appointment | committee
  expires_at  timestamptz,            -- 限期授权；到期失效
  created_at  timestamptz,
  updated_at  timestamptz,
  PRIMARY KEY (id)
);
-- 同一人同一空间同一来源仅一条（同步幂等的关键）
CREATE UNIQUE INDEX IF NOT EXISTS membership_uniq ON membership (user_id, space_id, source);
-- 同步器只动 source=hr_sync 的记录，按来源批量查询
CREATE INDEX IF NOT EXISTS membership_source_idx ON membership (source, space_id);
-- 按 space 列成员、按 user 查资格（判定入口）
CREATE INDEX IF NOT EXISTS membership_space_idx ON membership (space_id);
CREATE INDEX IF NOT EXISTS membership_user_idx ON membership (user_id);
-- 到期清理
CREATE INDEX IF NOT EXISTS membership_expires_idx ON membership (expires_at) WHERE expires_at IS NOT NULL;

-- 外部身份绑定：内部主体与外部 IdP 账号的映射
CREATE TABLE IF NOT EXISTS identity_link (
  id           text        NOT NULL,
  user_id      text        NOT NULL,
  provider     text        NOT NULL,   -- local | dingtalk | feishu | wecom | oidc | hr
  external_id  text        NOT NULL,   -- 该来源下的唯一标识
  attributes   jsonb,                  -- 来源同步的属性（部门/项目/角色等）
  created_at   timestamptz,
  updated_at   timestamptz,
  PRIMARY KEY (id)
);
-- 外部账号唯一（幂等同步的关键）
CREATE UNIQUE INDEX IF NOT EXISTS identity_link_uniq ON identity_link (provider, external_id);
-- 按内部主体查全部外部身份
CREATE INDEX IF NOT EXISTS identity_link_user_idx ON identity_link (user_id);
