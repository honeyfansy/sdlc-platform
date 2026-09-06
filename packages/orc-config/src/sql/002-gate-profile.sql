-- 002-gate-profile.sql — M-ORC-05 可复用门禁配置单元 + 模板阶段绑定（配置即数据外置）
--
-- 用法：
--   1) 运行时：ensureGateProfileSchema(pool)（src/postgres-gate-profile-repository.ts）
--      以本文件为唯一 DDL 真源，幂等执行（CREATE TABLE IF NOT EXISTS）。
--   2) 运维/迁移：psql "$DATABASE_URL" -f packages/orc-config/src/sql/002-gate-profile.sql
--
-- 语义：
--   - gate_profile 主键 (id, version)：一个复用配置单元的多版本行（compareVersions 取最新）。
--   - gate_profile_binding 主键 (template_id, template_version, stage_id)：
--     一个模板版本的某阶段，绑定到某个 profile（profile_version 可空 = 解析当前最新）。
--   - gates 存 jsonb：GateConfig（l1/l2/l3 嵌套结构），由仓储序列化/反序列化。
CREATE TABLE IF NOT EXISTS gate_profile (
  id          text NOT NULL,
  version     text NOT NULL,
  name        text NOT NULL,
  scope       text NOT NULL,
  description text,
  gates       jsonb NOT NULL,
  PRIMARY KEY (id, version)
);

CREATE TABLE IF NOT EXISTS gate_profile_binding (
  template_id      text NOT NULL,
  template_version text NOT NULL,
  stage_id         text NOT NULL,
  profile_id       text NOT NULL,
  profile_version  text,
  PRIMARY KEY (template_id, template_version, stage_id)
);
