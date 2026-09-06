-- 001-org.sql — 组织与需求管理域 7 张表（应用层业务域，DDL 真源）
--
-- 用法：
--   1) 运行时：`ensureOrgSchema(pool)`（src/postgres-org-repository.ts）幂等执行本文件。
--   2) 运维/迁移：psql "$DATABASE_URL" -f packages/org/src/sql/001-org.sql
--
-- 设计语义（Grill Me 收敛）：
--   - id 一律 text（应用层生成 UUID 字符串，与 flow_template 保持一致，不依赖 pgcrypto）。
--   - sys_user.username 不再全局唯一（自建 fansy.li 与钉钉 fansy.li 可并存）：
--     唯一性收窄到「本地账号（auth_source='local'）内唯一」，见文件末尾幂等迁移
--     （sys_user_local_username_uniq 部分唯一索引）；钉钉用户也有 username（email @ 前缀）。
--   - sys_user.dingtalk_union_id 唯一但可空：NULL 之间不冲突（多个本地账号均可为空）。
--   - team_member 多对多（UNIQUE(team_id,user_id)），借调 = 插入一条记录。
--   - requirement.project_id 唯一：需求即项目，一个需求跑一条流程。
--   - requirement.lifecycle = draft/active/done/archived/cancelled；current_stage 表示进行到哪个阶段。
--   - requirement_stage_assignment：owner_ids/approver_ids 存 jsonb（多人），approver_ids 空数组 = 不审批。
--   - team_member.functional_role（#10）：职能角色（product/architect/tech-lead/test-lead），RACI 审批推导用，可空。
--   - approval_ticket（G-15/#11）：高危操作审批单，status = pending/approved/rejected 单向流转，
--     终态判定由仓储层 decide 保证（仅 pending 可裁决）；approver_ids 存 jsonb（多人，RACI 的 A 角色），
--     approval_rule（any/majority/unanimous，缺省 any）+ approvals（逐票留痕 jsonb）支持多审批人语义。
CREATE TABLE IF NOT EXISTS sys_user (
  id                text        NOT NULL,
  username          text,
  password_hash     text,
  dingtalk_union_id text,
  dingtalk_user_id  text,
  name              text        NOT NULL,
  avatar            text,
  auth_source       text        NOT NULL,
  status            text        NOT NULL,
  is_global_admin   boolean     NOT NULL DEFAULT false,
  created_at        timestamptz,
  updated_at        timestamptz,
  PRIMARY KEY (id),
  UNIQUE (dingtalk_union_id)
);

CREATE TABLE IF NOT EXISTS team (
  id                    text        NOT NULL,
  code                  text        NOT NULL,
  name                  text        NOT NULL,
  description           text,
  parent_id             text,
  template_ref_id       text,
  template_ref_version  text,
  created_at            timestamptz,
  updated_at            timestamptz,
  PRIMARY KEY (id),
  UNIQUE (code)
);
-- 团队多层级（最多两级：一级团队 → 二级小团队）+ 模板挂载（一级挂默认、二级可覆盖）：
-- 既有部署幂等升级加列（parent_id 空 = 一级团队；template_ref_id/version 空 = 继承上级/默认）
ALTER TABLE team ADD COLUMN IF NOT EXISTS parent_id text;
ALTER TABLE team ADD COLUMN IF NOT EXISTS template_ref_id text;
ALTER TABLE team ADD COLUMN IF NOT EXISTS template_ref_version text;

CREATE TABLE IF NOT EXISTS team_member (
  id               text        NOT NULL,
  team_id          text        NOT NULL,
  user_id          text        NOT NULL,
  role             text        NOT NULL,
  sub_admin        boolean     NOT NULL DEFAULT false,
  functional_role  text,
  created_at       timestamptz,
  PRIMARY KEY (id),
  UNIQUE (team_id, user_id)
);
-- #10 RACI 审批推导：既有部署幂等升级加列
ALTER TABLE team_member ADD COLUMN IF NOT EXISTS functional_role text;

CREATE TABLE IF NOT EXISTS requirement (
  id                   text        NOT NULL,
  project_id           text        NOT NULL,
  title                text        NOT NULL,
  description          text,
  team_id              text,
  owner_id             text        NOT NULL,
  priority             text,
  due_date             text,
  max_impact           boolean,
  lifecycle            text        NOT NULL,
  current_stage        text,
  template_ref_id      text        NOT NULL,
  template_ref_version text        NOT NULL,
  created_by           text,
  created_at           timestamptz,
  updated_at           timestamptz,
  PRIMARY KEY (id),
  UNIQUE (project_id)
);

CREATE TABLE IF NOT EXISTS requirement_stage_assignment (
  id              text        NOT NULL,
  requirement_id  text        NOT NULL,
  stage_id        text        NOT NULL,
  owner_ids       jsonb       NOT NULL,
  approver_ids    jsonb       NOT NULL,
  review_required boolean     NOT NULL,
  created_at      timestamptz,
  updated_at      timestamptz,
  PRIMARY KEY (id),
  UNIQUE (requirement_id, stage_id)
);

-- 审批记录：每阶段每个审批人一次裁决（UNIQUE(requirement_id,stage_id,approver_id)）。
-- 全票 approve 才由编排层放行到下一阶段；任一 reject/request-changes 即打回。
CREATE TABLE IF NOT EXISTS approval_log (
  id             text        NOT NULL,
  requirement_id text        NOT NULL,
  stage_id       text        NOT NULL,
  approver_id    text        NOT NULL,
  decision       text        NOT NULL,
  comment        text,
  created_at     timestamptz,
  PRIMARY KEY (id),
  UNIQUE (requirement_id, stage_id, approver_id)
);

-- 流程模板（可定制：阶段列表 + 每阶段审批开关；不含具体人）。
-- stages 存 jsonb：RequirementTemplateStage[]（stageId/approvalRequired/reviewRequired）。
CREATE TABLE IF NOT EXISTS requirement_template (
  id         text        NOT NULL,
  code       text        NOT NULL,
  name       text        NOT NULL,
  version    text        NOT NULL,
  stages     jsonb       NOT NULL,
  enabled    boolean     NOT NULL,
  created_at timestamptz,
  updated_at timestamptz,
  PRIMARY KEY (id),
  UNIQUE (code, version)
);

-- 高危操作审批单（G-15，WBS 7.2/5.6）：AI 产物合并/发布/删除、依赖源变更等异步审批 + 审计记录。
-- 整单即审计记录：requester_id（发起人）/ approver_ids（RACI 的 A 角色，jsonb 多人）/
-- approval_rule（#11 多审批人定案规则：any/majority/unanimous，缺省 any）/
-- approvals（#11 逐票投票留痕，jsonb：ApprovalTicketVote[]）/ decision / comment / decided_at。
-- 状态机（仓储层 decide 保证）：仅 status='pending' 可裁决；按规则定案，终态不可再裁决。
CREATE TABLE IF NOT EXISTS approval_ticket (
  id             text        NOT NULL,
  requirement_id text        NOT NULL,
  operation      text        NOT NULL,
  risk           text        NOT NULL,
  description    text        NOT NULL,
  status         text        NOT NULL,
  requester_id   text        NOT NULL,
  approver_ids   jsonb       NOT NULL,
  approval_rule  text,
  approvals      jsonb,
  decision       text,
  comment        text,
  created_at     timestamptz,
  decided_at     timestamptz,
  PRIMARY KEY (id)
);
-- #11 多审批人语义：既有部署幂等升级加列（缺省按 any 处理，向后兼容）
ALTER TABLE approval_ticket ADD COLUMN IF NOT EXISTS approval_rule text;
ALTER TABLE approval_ticket ADD COLUMN IF NOT EXISTS approvals jsonb;

-- 阶段文档（缺口②：人上传/粘贴的阶段文档，文档驱动 SDLC）。
-- 语义：每个阶段一份独立文档，产品随时上传（file）/ 粘贴（paste）二选一；
-- 每次上传/粘贴生成一条新记录（追加式历史，latest = uploaded_at 最大的那条）；
-- version 由服务端按阶段自动 v1 / 递增，存 text（'v1'、'v2'…）。
CREATE TABLE IF NOT EXISTS stage_document (
  id             text        NOT NULL,
  requirement_id text        NOT NULL,
  stage_id       text        NOT NULL,
  title          text        NOT NULL,
  content        text        NOT NULL,
  content_type   text        NOT NULL,
  uploaded_by    text        NOT NULL,
  uploaded_at    timestamptz NOT NULL,
  version        text,
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS idx_stage_document_requirement_stage
  ON stage_document (requirement_id, stage_id);

-- 需求可无团队（创建时只选模板）：既有部署幂等迁移，重复执行无副作用
ALTER TABLE requirement ALTER COLUMN team_id DROP NOT NULL;

-- max_impact 高影响需求标注（WBS 4.4）：补列幂等迁移（旧库缺此列，CREATE TABLE IF NOT EXISTS 不补列）
ALTER TABLE requirement ADD COLUMN IF NOT EXISTS max_impact boolean;

-- 平台超管（is_global_admin）：既有部署幂等升级加列；admin 账号兜底置为超管
ALTER TABLE sys_user ADD COLUMN IF NOT EXISTS is_global_admin boolean NOT NULL DEFAULT false;
UPDATE sys_user SET is_global_admin = true WHERE username = 'admin' AND is_global_admin = false;

-- 团队子管理员（sub_admin）：lead 隐式，此列仅用于 lead 委派的普通成员；既有部署幂等升级加列
ALTER TABLE team_member ADD COLUMN IF NOT EXISTS sub_admin boolean NOT NULL DEFAULT false;

-- 换人审计（stage_reassignment_audit）：append-only，每次换人一条，不额外走审批
CREATE TABLE IF NOT EXISTS stage_reassignment_audit (
  id             text        NOT NULL,
  requirement_id text        NOT NULL,
  stage_id       text        NOT NULL,
  target         text        NOT NULL,
  operator_id    text        NOT NULL,
  from_user_id   text        NOT NULL,
  to_user_id     text        NOT NULL,
  reason         text        NOT NULL,
  created_at     timestamptz NOT NULL,
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS idx_reassignment_audit_req ON stage_reassignment_audit (requirement_id);
CREATE INDEX IF NOT EXISTS idx_reassignment_audit_req_stage ON stage_reassignment_audit (requirement_id, stage_id);

-- 用户名唯一性收窄到本地账号（自建/钉钉同名可并存）
ALTER TABLE sys_user DROP CONSTRAINT IF EXISTS sys_user_username_key;
CREATE UNIQUE INDEX IF NOT EXISTS sys_user_local_username_uniq
  ON sys_user (username) WHERE auth_source = 'local';

-- 阶段文档多类型/多篇演进（批次3 #4，向后兼容）：
--  - doc_type：文档类型 key（对应 flow 模板阶段 docTypes[].key），旧数据归 'default'；
--  - doc_key：篇标识（同篇多次上传/粘贴共享，篇内版本链递增），旧数据回填 = 自身 id（单篇）；
--  - doc_name：篇名（上传=原文件名 / 粘贴=自定义标题），旧数据回填 title；
--  - 既有 stage_document 索引覆盖 (requirement_id, stage_id)，新增 doc_type/doc_key 不额外建索引（量小）。
ALTER TABLE stage_document ADD COLUMN IF NOT EXISTS doc_type text;
ALTER TABLE stage_document ADD COLUMN IF NOT EXISTS doc_key text;
ALTER TABLE stage_document ADD COLUMN IF NOT EXISTS doc_name text;
