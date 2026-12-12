/**
 * @dlc/org — Postgres 仓储（真实持久化，重启不丢）。
 *
 * 与 InMemory 实现同一 OrgRepository 接口。连接管理（依赖倒置）：Pool 由组合根注入，
 * 本模块仅在自建 Pool（连接串 / PoolConfig / DATABASE_URL）时提供 close()。
 * 依赖边界（AT-1）：仅 import pg + node:*（不依赖任何 orc-* 包）。
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import type {
  ApprovalRepository,
  ApprovalTicket,
  ApprovalTicketDecision,
  ApprovalTicketDecisionHook,
  ApprovalTicketListFilter,
  ApprovalTicketRepository,
  ChangeRequestRepository,
  ChangeRequestStatus,
  IdentityLinkRepository,
  MembershipListFilter,
  MembershipRepository,
  OrgRepository,
  ReassignmentAuditRepository,
  RequirementListFilter,
  RequirementRepository,
  SpaceListFilter,
  SpaceRepository,
  StageAssignmentRepository,
  StageDocumentRepository,
  TeamMemberRepository,
  TeamRepository,
  TemplateRepository,
  UserRepository,
} from './org-repository.js';
import { ApprovalTicketStateError, runDecisionHook } from './org-repository.js';
import { settleApproval } from './approval-rule.js';
import type {
  ApprovalLog,
  ApprovalRule,
  ApprovalTicketVote,
  ChangeRequest,
  IdentityLink,
  IdentityProvider,
  Membership,
  ReassignmentAudit,
  ReassignmentTarget,
  Requirement,
  RequirementTemplate,
  RequirementTemplateStage,
  Space,
  StageAssignment,
  StageDocument,
  Team,
  TeamMember,
  User,
} from './types.js';

const DEFAULT_DATABASE_URL = 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc';

/** 构造入参：注入的 Pool，或连接串 / PoolConfig（此时自建 Pool） */
export type PostgresOrgRepositoryOptions = pg.Pool | pg.PoolConfig | string;

/** 幂等建表（DDL 真源：src/sql/001-org.sql + 002-identity-space.sql）。 */
export async function ensureOrgSchema(pool: pg.Pool): Promise<void> {
  const orgDdl = readFileSync(new URL('./sql/001-org.sql', import.meta.url), 'utf8');
  await pool.query(orgDdl);
  const identityDdl = readFileSync(new URL('./sql/002-identity-space.sql', import.meta.url), 'utf8');
  await pool.query(identityDdl);
  const changeDdl = readFileSync(new URL('./sql/003-change-request.sql', import.meta.url), 'utf8');
  await pool.query(changeDdl);
}

function isPgPool(value: unknown): value is pg.Pool {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as pg.Pool).query === 'function' &&
    typeof (value as pg.Pool).end === 'function'
  );
}

function resolveConnectionString(poolOrConfig: pg.PoolConfig | string | undefined): string {
  if (typeof poolOrConfig === 'string') {
    return poolOrConfig.trim() === ''
      ? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL
      : poolOrConfig;
  }
  if (poolOrConfig !== undefined) {
    return poolOrConfig.connectionString ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
  }
  return process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
}

function iso(d: Date | null | undefined): string | undefined {
  return d == null ? undefined : d.toISOString();
}
function jsonOrNull(v: unknown): string | null {
  return v === undefined ? null : JSON.stringify(v);
}

// ===========================================================================
// User
// ===========================================================================

interface UserRow {
  id: string;
  username: string | null;
  password_hash: string | null;
  dingtalk_union_id: string | null;
  dingtalk_user_id: string | null;
  name: string;
  avatar: string | null;
  auth_source: User['authSource'];
  status: User['status'];
  is_global_admin: boolean;
  created_at: Date | null;
  updated_at: Date | null;
}

const USER_COLUMNS =
  'id, username, password_hash, dingtalk_union_id, dingtalk_user_id, name, avatar, auth_source, status, is_global_admin, created_at, updated_at';

function rowToUser(row: UserRow): User {
  return {
    id: row.id,
    ...(row.username != null ? { username: row.username } : {}),
    ...(row.password_hash != null ? { passwordHash: row.password_hash } : {}),
    ...(row.dingtalk_union_id != null ? { dingtalkUnionId: row.dingtalk_union_id } : {}),
    ...(row.dingtalk_user_id != null ? { dingtalkUserId: row.dingtalk_user_id } : {}),
    name: row.name,
    ...(row.avatar != null ? { avatar: row.avatar } : {}),
    authSource: row.auth_source,
    status: row.status,
    ...(row.is_global_admin ? { isGlobalAdmin: row.is_global_admin } : {}),
    ...(iso(row.created_at) !== undefined ? { createdAt: iso(row.created_at) } : {}),
    ...(iso(row.updated_at) !== undefined ? { updatedAt: iso(row.updated_at) } : {}),
  };
}

class PostgresUserRepository implements UserRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(user: User): Promise<void> {
    await this.pool.query(
      `INSERT INTO sys_user
         (id, username, password_hash, dingtalk_union_id, dingtalk_user_id, name, avatar, auth_source, status, is_global_admin, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (id) DO UPDATE SET
         username          = EXCLUDED.username,
         password_hash     = EXCLUDED.password_hash,
         dingtalk_union_id = EXCLUDED.dingtalk_union_id,
         dingtalk_user_id  = EXCLUDED.dingtalk_user_id,
         name              = EXCLUDED.name,
         avatar            = EXCLUDED.avatar,
         auth_source       = EXCLUDED.auth_source,
         status            = EXCLUDED.status,
         is_global_admin   = EXCLUDED.is_global_admin,
         updated_at        = EXCLUDED.updated_at`,
      [
        user.id,
        user.username ?? null,
        user.passwordHash ?? null,
        user.dingtalkUnionId ?? null,
        user.dingtalkUserId ?? null,
        user.name,
        user.avatar ?? null,
        user.authSource,
        user.status,
        user.isGlobalAdmin ?? false,
        user.createdAt ?? null,
        user.updatedAt ?? null,
      ],
    );
  }

  async get(id: string): Promise<User | undefined> {
    const { rows } = await this.pool.query<UserRow>(
      `SELECT ${USER_COLUMNS} FROM sys_user WHERE id = $1`,
      [id],
    );
    return rows[0] === undefined ? undefined : rowToUser(rows[0]);
  }

  async getByUnionId(unionId: string): Promise<User | undefined> {
    const { rows } = await this.pool.query<UserRow>(
      `SELECT ${USER_COLUMNS} FROM sys_user WHERE dingtalk_union_id = $1`,
      [unionId],
    );
    return rows[0] === undefined ? undefined : rowToUser(rows[0]);
  }

  async getByUsername(
    username: string,
    opts?: { authSource?: User['authSource'] },
  ): Promise<User | undefined> {
    if (opts?.authSource !== undefined) {
      const { rows } = await this.pool.query<UserRow>(
        `SELECT ${USER_COLUMNS} FROM sys_user WHERE username = $1 AND auth_source = $2`,
        [username, opts.authSource],
      );
      return rows[0] === undefined ? undefined : rowToUser(rows[0]);
    }
    const { rows } = await this.pool.query<UserRow>(
      `SELECT ${USER_COLUMNS} FROM sys_user WHERE username = $1`,
      [username],
    );
    return rows[0] === undefined ? undefined : rowToUser(rows[0]);
  }

  async list(): Promise<User[]> {
    const { rows } = await this.pool.query<UserRow>(
      `SELECT ${USER_COLUMNS} FROM sys_user ORDER BY created_at`,
    );
    return rows.map(rowToUser);
  }
}

// ===========================================================================
// Team
// ===========================================================================

interface TeamRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  parent_id: string | null;
  template_ref_id: string | null;
  template_ref_version: string | null;
  created_at: Date | null;
  updated_at: Date | null;
}

const TEAM_COLUMNS =
  'id, code, name, description, parent_id, template_ref_id, template_ref_version, created_at, updated_at';

function rowToTeam(row: TeamRow): Team {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    ...(row.description != null ? { description: row.description } : {}),
    ...(row.parent_id != null && row.parent_id !== '' ? { parentId: row.parent_id } : {}),
    ...(row.template_ref_id != null && row.template_ref_id !== ''
      ? {
          templateRefId: row.template_ref_id,
          ...(row.template_ref_version != null ? { templateRefVersion: row.template_ref_version } : {}),
        }
      : {}),
    ...(iso(row.created_at) !== undefined ? { createdAt: iso(row.created_at) } : {}),
    ...(iso(row.updated_at) !== undefined ? { updatedAt: iso(row.updated_at) } : {}),
  };
}

class PostgresTeamRepository implements TeamRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(team: Team): Promise<void> {
    await this.pool.query(
      `INSERT INTO team (id, code, name, description, parent_id, template_ref_id, template_ref_version, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO UPDATE SET
         code                 = EXCLUDED.code,
         name                 = EXCLUDED.name,
         description          = EXCLUDED.description,
         parent_id            = EXCLUDED.parent_id,
         template_ref_id      = EXCLUDED.template_ref_id,
         template_ref_version = EXCLUDED.template_ref_version,
         updated_at           = EXCLUDED.updated_at`,
      [
        team.id,
        team.code,
        team.name,
        team.description ?? null,
        team.parentId ?? null,
        team.templateRefId ?? null,
        team.templateRefVersion ?? null,
        team.createdAt ?? null,
        team.updatedAt ?? null,
      ],
    );
  }

  async get(id: string): Promise<Team | undefined> {
    const { rows } = await this.pool.query<TeamRow>(
      `SELECT ${TEAM_COLUMNS} FROM team WHERE id = $1`,
      [id],
    );
    return rows[0] === undefined ? undefined : rowToTeam(rows[0]);
  }

  async getByCode(code: string): Promise<Team | undefined> {
    const { rows } = await this.pool.query<TeamRow>(
      `SELECT ${TEAM_COLUMNS} FROM team WHERE code = $1`,
      [code],
    );
    return rows[0] === undefined ? undefined : rowToTeam(rows[0]);
  }

  async list(): Promise<Team[]> {
    const { rows } = await this.pool.query<TeamRow>(
      `SELECT ${TEAM_COLUMNS} FROM team ORDER BY code`,
    );
    return rows.map(rowToTeam);
  }

  async listByParent(parentId?: string): Promise<Team[]> {
    if (parentId === undefined || parentId === '') {
      const { rows } = await this.pool.query<TeamRow>(
        `SELECT ${TEAM_COLUMNS} FROM team WHERE parent_id IS NULL OR parent_id = '' ORDER BY code`,
      );
      return rows.map(rowToTeam);
    }
    const { rows } = await this.pool.query<TeamRow>(
      `SELECT ${TEAM_COLUMNS} FROM team WHERE parent_id = $1 ORDER BY code`,
      [parentId],
    );
    return rows.map(rowToTeam);
  }
}

// ===========================================================================
// TeamMember
// ===========================================================================

interface TeamMemberRow {
  id: string;
  team_id: string;
  user_id: string;
  role: TeamMember['role'];
  sub_admin: boolean;
  functional_role: string | null;
  created_at: Date | null;
}

function rowToMember(row: TeamMemberRow): TeamMember {
  return {
    id: row.id,
    teamId: row.team_id,
    userId: row.user_id,
    role: row.role,
    ...(row.sub_admin ? { subAdmin: row.sub_admin } : {}),
    ...(row.functional_role != null ? { functionalRole: row.functional_role } : {}),
    ...(iso(row.created_at) !== undefined ? { createdAt: iso(row.created_at) } : {}),
  };
}

class PostgresTeamMemberRepository implements TeamMemberRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(member: TeamMember): Promise<void> {
    await this.pool.query(
      `INSERT INTO team_member (id, team_id, user_id, role, sub_admin, functional_role, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (team_id, user_id) DO UPDATE SET
         role             = EXCLUDED.role,
         sub_admin        = EXCLUDED.sub_admin,
         functional_role  = EXCLUDED.functional_role,
         created_at       = EXCLUDED.created_at`,
      [member.id, member.teamId, member.userId, member.role, member.subAdmin ?? false, member.functionalRole ?? null, member.createdAt ?? null],
    );
  }

  async remove(teamId: string, userId: string): Promise<void> {
    await this.pool.query(`DELETE FROM team_member WHERE team_id = $1 AND user_id = $2`, [
      teamId,
      userId,
    ]);
  }

  async listByTeam(teamId: string): Promise<TeamMember[]> {
    const { rows } = await this.pool.query<TeamMemberRow>(
      `SELECT id, team_id, user_id, role, sub_admin, functional_role, created_at FROM team_member WHERE team_id = $1`,
      [teamId],
    );
    return rows.map(rowToMember);
  }

  async listByUser(userId: string): Promise<TeamMember[]> {
    const { rows } = await this.pool.query<TeamMemberRow>(
      `SELECT id, team_id, user_id, role, sub_admin, functional_role, created_at FROM team_member WHERE user_id = $1`,
      [userId],
    );
    return rows.map(rowToMember);
  }
}

// ===========================================================================
// Requirement
// ===========================================================================

interface RequirementRow {
  id: string;
  project_id: string;
  title: string;
  description: string | null;
  team_id: string | null;
  owner_id: string;
  priority: string | null;
  due_date: string | null;
  max_impact: boolean | null;
  lifecycle: Requirement['lifecycle'];
  current_stage: string | null;
  template_ref_id: string;
  template_ref_version: string;
  created_by: string | null;
  created_at: Date | null;
  updated_at: Date | null;
}

function rowToRequirement(row: RequirementRow): Requirement {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    ...(row.description != null ? { description: row.description } : {}),
    ...(row.team_id != null ? { teamId: row.team_id } : {}),
    ownerId: row.owner_id,
    ...(row.priority != null ? { priority: row.priority } : {}),
    ...(row.due_date != null ? { dueDate: row.due_date } : {}),
    ...(row.max_impact != null ? { maxImpact: row.max_impact } : {}),
    lifecycle: row.lifecycle,
    ...(row.current_stage != null ? { currentStage: row.current_stage } : {}),
    templateRefId: row.template_ref_id,
    templateRefVersion: row.template_ref_version,
    ...(row.created_by != null ? { createdBy: row.created_by } : {}),
    ...(iso(row.created_at) !== undefined ? { createdAt: iso(row.created_at) } : {}),
    ...(iso(row.updated_at) !== undefined ? { updatedAt: iso(row.updated_at) } : {}),
  };
}

const REQUIREMENT_COLUMNS =
  'id, project_id, title, description, team_id, owner_id, priority, due_date, max_impact, lifecycle, current_stage, template_ref_id, template_ref_version, created_by, created_at, updated_at';

class PostgresRequirementRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(req: Requirement): Promise<void> {
    await this.pool.query(
      `INSERT INTO requirement
         (id, project_id, title, description, team_id, owner_id, priority, due_date, max_impact,
          lifecycle, current_stage, template_ref_id, template_ref_version, created_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT (id) DO UPDATE SET
         project_id           = EXCLUDED.project_id,
         title                = EXCLUDED.title,
         description          = EXCLUDED.description,
         team_id              = EXCLUDED.team_id,
         owner_id             = EXCLUDED.owner_id,
         priority             = EXCLUDED.priority,
         due_date             = EXCLUDED.due_date,
         max_impact           = EXCLUDED.max_impact,
         lifecycle            = EXCLUDED.lifecycle,
         current_stage        = EXCLUDED.current_stage,
         template_ref_id      = EXCLUDED.template_ref_id,
         template_ref_version = EXCLUDED.template_ref_version,
         created_by           = EXCLUDED.created_by,
         updated_at           = EXCLUDED.updated_at`,
      [
        req.id,
        req.projectId,
        req.title,
        req.description ?? null,
        req.teamId ?? null,
        req.ownerId,
        req.priority ?? null,
        req.dueDate ?? null,
        req.maxImpact ?? null,
        req.lifecycle,
        req.currentStage ?? null,
        req.templateRefId,
        req.templateRefVersion,
        req.createdBy ?? null,
        req.createdAt ?? null,
        req.updatedAt ?? null,
      ],
    );
  }

  async get(id: string): Promise<Requirement | undefined> {
    const { rows } = await this.pool.query<RequirementRow>(
      `SELECT ${REQUIREMENT_COLUMNS} FROM requirement WHERE id = $1`,
      [id],
    );
    return rows[0] === undefined ? undefined : rowToRequirement(rows[0]);
  }

  async getByProjectId(projectId: string): Promise<Requirement | undefined> {
    const { rows } = await this.pool.query<RequirementRow>(
      `SELECT ${REQUIREMENT_COLUMNS} FROM requirement WHERE project_id = $1`,
      [projectId],
    );
    return rows[0] === undefined ? undefined : rowToRequirement(rows[0]);
  }

  async list(filter: RequirementListFilter = {}): Promise<Requirement[]> {
    const { where, params } = this.where(filter);
    let sql = `SELECT ${REQUIREMENT_COLUMNS} FROM requirement ${where} ORDER BY created_at DESC`;
    if (filter.limit !== undefined) {
      params.push(filter.limit);
      sql += ` LIMIT $${params.length}`;
    }
    if (filter.offset !== undefined) {
      params.push(filter.offset);
      sql += ` OFFSET $${params.length}`;
    }
    const { rows } = await this.pool.query<RequirementRow>(sql, params);
    return rows.map(rowToRequirement);
  }

  async count(filter: RequirementListFilter = {}): Promise<number> {
    const { where, params } = this.where(filter);
    const { rows } = await this.pool.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM requirement ${where}`,
      params,
    );
    return Number(rows[0]?.n ?? 0);
  }

  private where(filter: RequirementListFilter): { where: string; params: unknown[] } {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.teamId !== undefined) {
      params.push(filter.teamId);
      clauses.push(`team_id = $${params.length}`);
    }
    if (filter.lifecycle !== undefined) {
      params.push(filter.lifecycle);
      clauses.push(`lifecycle = $${params.length}`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return { where, params };
  }
}

// ===========================================================================
// StageAssignment
// ===========================================================================

interface StageAssignmentRow {
  id: string;
  requirement_id: string;
  stage_id: string;
  owner_ids: string[];
  approver_ids: string[];
  review_required: boolean;
  created_at: Date | null;
  updated_at: Date | null;
}

function rowToAssignment(row: StageAssignmentRow): StageAssignment {
  return {
    id: row.id,
    requirementId: row.requirement_id,
    stageId: row.stage_id,
    ownerIds: row.owner_ids,
    approverIds: row.approver_ids,
    reviewRequired: row.review_required,
    ...(iso(row.created_at) !== undefined ? { createdAt: iso(row.created_at) } : {}),
    ...(iso(row.updated_at) !== undefined ? { updatedAt: iso(row.updated_at) } : {}),
  };
}

class PostgresStageAssignmentRepository implements StageAssignmentRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(a: StageAssignment): Promise<void> {
    await this.pool.query(
      `INSERT INTO requirement_stage_assignment
         (id, requirement_id, stage_id, owner_ids, approver_ids, review_required, created_at, updated_at)
       VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8)
       ON CONFLICT (requirement_id, stage_id) DO UPDATE SET
         owner_ids      = EXCLUDED.owner_ids,
         approver_ids   = EXCLUDED.approver_ids,
         review_required = EXCLUDED.review_required,
         updated_at     = EXCLUDED.updated_at`,
      [
        a.id,
        a.requirementId,
        a.stageId,
        JSON.stringify(a.ownerIds),
        JSON.stringify(a.approverIds),
        a.reviewRequired,
        a.createdAt ?? null,
        a.updatedAt ?? null,
      ],
    );
  }

  async listByRequirement(requirementId: string): Promise<StageAssignment[]> {
    const { rows } = await this.pool.query<StageAssignmentRow>(
      `SELECT id, requirement_id, stage_id, owner_ids, approver_ids, review_required, created_at, updated_at
       FROM requirement_stage_assignment WHERE requirement_id = $1`,
      [requirementId],
    );
    return rows.map(rowToAssignment);
  }
}

// ===========================================================================
// ApprovalLog
// ===========================================================================

interface ApprovalLogRow {
  id: string;
  requirement_id: string;
  stage_id: string;
  approver_id: string;
  decision: ApprovalLog['decision'];
  comment: string | null;
  created_at: Date | null;
}

function rowToApprovalLog(row: ApprovalLogRow): ApprovalLog {
  return {
    id: row.id,
    requirementId: row.requirement_id,
    stageId: row.stage_id,
    approverId: row.approver_id,
    decision: row.decision,
    ...(row.comment != null ? { comment: row.comment } : {}),
    ...(iso(row.created_at) !== undefined ? { createdAt: iso(row.created_at) } : {}),
  };
}

class PostgresApprovalRepository implements ApprovalRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(log: ApprovalLog): Promise<void> {
    await this.pool.query(
      `INSERT INTO approval_log
         (id, requirement_id, stage_id, approver_id, decision, comment, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (requirement_id, stage_id, approver_id) DO UPDATE SET
         decision   = EXCLUDED.decision,
         comment    = EXCLUDED.comment,
         created_at = EXCLUDED.created_at`,
      [
        log.id,
        log.requirementId,
        log.stageId,
        log.approverId,
        log.decision,
        log.comment ?? null,
        log.createdAt ?? null,
      ],
    );
  }

  async listByRequirement(requirementId: string): Promise<ApprovalLog[]> {
    const { rows } = await this.pool.query<ApprovalLogRow>(
      `SELECT id, requirement_id, stage_id, approver_id, decision, comment, created_at
       FROM approval_log WHERE requirement_id = $1`,
      [requirementId],
    );
    return rows.map(rowToApprovalLog);
  }
}

// ===========================================================================
// ApprovalTicket（G-15 高危操作审批单：待批队列 + 异步审批 + 审计记录）
// ===========================================================================

interface ApprovalTicketRow {
  id: string;
  requirement_id: string;
  operation: string;
  risk: ApprovalTicket['risk'];
  description: string;
  status: ApprovalTicket['status'];
  requester_id: string;
  approver_ids: string[];
  approval_rule: ApprovalRule | null;
  approvals: ApprovalTicketVote[] | null;
  decision: ApprovalTicket['decision'] | null;
  comment: string | null;
  created_at: Date | null;
  decided_at: Date | null;
}

const APPROVAL_TICKET_COLUMNS =
  'id, requirement_id, operation, risk, description, status, requester_id, approver_ids, approval_rule, approvals, decision, comment, created_at, decided_at';

function rowToApprovalTicket(row: ApprovalTicketRow): ApprovalTicket {
  return {
    id: row.id,
    requirementId: row.requirement_id,
    operation: row.operation,
    risk: row.risk,
    description: row.description,
    status: row.status,
    requesterId: row.requester_id,
    approverIds: row.approver_ids,
    ...(row.approval_rule != null ? { approvalRule: row.approval_rule } : {}),
    ...(row.approvals != null ? { approvals: row.approvals } : {}),
    ...(row.decision != null ? { decision: row.decision } : {}),
    ...(row.comment != null ? { comment: row.comment } : {}),
    ...(iso(row.created_at) !== undefined ? { createdAt: iso(row.created_at) } : {}),
    ...(iso(row.decided_at) !== undefined ? { decidedAt: iso(row.decided_at) } : {}),
  };
}

class PostgresApprovalTicketRepository implements ApprovalTicketRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(ticket: ApprovalTicket): Promise<void> {
    await this.pool.query(
      `INSERT INTO approval_ticket
         (id, requirement_id, operation, risk, description, status, requester_id,
          approver_ids, approval_rule, approvals, decision, comment, created_at, decided_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10::jsonb,$11,$12,$13,$14)
       ON CONFLICT (id) DO UPDATE SET
         requirement_id = EXCLUDED.requirement_id,
         operation      = EXCLUDED.operation,
         risk           = EXCLUDED.risk,
         description    = EXCLUDED.description,
         status         = EXCLUDED.status,
         requester_id   = EXCLUDED.requester_id,
         approver_ids   = EXCLUDED.approver_ids,
         approval_rule  = EXCLUDED.approval_rule,
         approvals      = EXCLUDED.approvals,
         decision       = EXCLUDED.decision,
         comment        = EXCLUDED.comment,
         decided_at     = EXCLUDED.decided_at`,
      [
        ticket.id,
        ticket.requirementId,
        ticket.operation,
        ticket.risk,
        ticket.description,
        ticket.status,
        ticket.requesterId,
        JSON.stringify(ticket.approverIds),
        ticket.approvalRule ?? null,
        ticket.approvals !== undefined ? JSON.stringify(ticket.approvals) : null,
        ticket.decision ?? null,
        ticket.comment ?? null,
        ticket.createdAt ?? null,
        ticket.decidedAt ?? null,
      ],
    );
  }

  async get(id: string): Promise<ApprovalTicket | undefined> {
    const { rows } = await this.pool.query<ApprovalTicketRow>(
      `SELECT ${APPROVAL_TICKET_COLUMNS} FROM approval_ticket WHERE id = $1`,
      [id],
    );
    return rows[0] === undefined ? undefined : rowToApprovalTicket(rows[0]);
  }

  async list(filter: ApprovalTicketListFilter = {}): Promise<ApprovalTicket[]> {
    const { where, params } = this.ticketWhere(filter);
    let sql = `SELECT ${APPROVAL_TICKET_COLUMNS} FROM approval_ticket ${where}
       ORDER BY (status = 'pending') DESC, created_at DESC`;
    if (filter.limit !== undefined) {
      params.push(filter.limit);
      sql += ` LIMIT $${params.length}`;
    }
    if (filter.offset !== undefined) {
      params.push(filter.offset);
      sql += ` OFFSET $${params.length}`;
    }
    const { rows } = await this.pool.query<ApprovalTicketRow>(sql, params);
    return rows.map(rowToApprovalTicket);
  }

  async count(filter: ApprovalTicketListFilter = {}): Promise<number> {
    const { where, params } = this.ticketWhere(filter);
    const { rows } = await this.pool.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM approval_ticket ${where}`,
      params,
    );
    return Number(rows[0]?.n ?? 0);
  }

  private ticketWhere(filter: ApprovalTicketListFilter): { where: string; params: unknown[] } {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.status !== undefined) {
      params.push(filter.status);
      clauses.push(`status = $${params.length}`);
    }
    if (filter.requirementId !== undefined) {
      params.push(filter.requirementId);
      clauses.push(`requirement_id = $${params.length}`);
    }
    if (filter.approverId !== undefined) {
      params.push(JSON.stringify([filter.approverId]));
      clauses.push(`approver_ids @> $${params.length}::jsonb`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return { where, params };
  }

  async decide(
    id: string,
    decision: ApprovalTicketDecision,
    onDecision?: ApprovalTicketDecisionHook,
  ): Promise<ApprovalTicket> {
    // 事务 + 行级锁（SELECT ... FOR UPDATE）：读-改-写原子完成，
    // 避免并发投票互相覆盖（多审批人语义下投票逐票累积，状态机 + 定案在事务内计算）。
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<ApprovalTicketRow>(
        `SELECT ${APPROVAL_TICKET_COLUMNS} FROM approval_ticket WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const row = rows[0];
      if (row === undefined) {
        await client.query('ROLLBACK');
        throw new Error(`审批单不存在: ${id}`);
      }
      const ticket = rowToApprovalTicket(row);
      if (ticket.status !== 'pending') {
        await client.query('ROLLBACK');
        const done = ticket.status === 'approved' ? '已通过' : '已驳回';
        throw new ApprovalTicketStateError(`审批单 ${id} ${done}，不可重复裁决`);
      }
      const rule = ticket.approvalRule ?? 'any';
      if (!ticket.approverIds.includes(decision.approverId)) {
        await client.query('ROLLBACK');
        throw new Error(`审批人 ${decision.approverId} 不在审批名单`);
      }
      const votes = ticket.approvals ?? [];
      if (votes.some((v) => v.approverId === decision.approverId)) {
        await client.query('ROLLBACK');
        throw new ApprovalTicketStateError(`审批人 ${decision.approverId} 已裁决，不可重复投票`);
      }
      const vote: ApprovalTicketVote = {
        approverId: decision.approverId,
        decision: decision.decision,
        ...(decision.comment?.trim() ? { comment: decision.comment.trim() } : {}),
        decidedAt: new Date().toISOString(),
      };
      const nextVotes = [...votes, vote];
      const outcome = settleApproval(rule, nextVotes, ticket.approverIds);
      const { rows: updated } = await client.query<ApprovalTicketRow>(
        `UPDATE approval_ticket
            SET status = $2, decision = $3, comment = $4, decided_at = $5, approvals = $6::jsonb
          WHERE id = $1
          RETURNING ${APPROVAL_TICKET_COLUMNS}`,
        [
          id,
          outcome.settled && outcome.status !== undefined ? outcome.status : 'pending',
          outcome.settled ? (outcome.status === 'approved' ? 'approve' : 'reject') : null,
          outcome.settled ? (vote.comment ?? null) : null,
          outcome.settled ? vote.decidedAt : null,
          JSON.stringify(nextVotes),
        ],
      );
      const updatedRow = updated[0];
      if (updatedRow === undefined) {
        await client.query('ROLLBACK');
        throw new Error(`审批单更新失败: ${id}`);
      }
      await client.query('COMMIT');
      const finalized = rowToApprovalTicket(updatedRow);
      // #9 定案后回调（仅进入终态时触发；事务已提交，失败旁路记日志不阻断裁决落库）
      if (outcome.settled && outcome.status !== undefined) {
        await runDecisionHook(onDecision, finalized, decision);
      }
      return finalized;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}

// ===========================================================================
// RequirementTemplate
// ===========================================================================

interface RequirementTemplateRow {
  id: string;
  code: string;
  name: string;
  version: string;
  stages: RequirementTemplateStage[];
  enabled: boolean;
  created_at: Date | null;
  updated_at: Date | null;
}

function rowToTemplate(row: RequirementTemplateRow): RequirementTemplate {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    version: row.version,
    stages: row.stages,
    enabled: row.enabled,
    ...(iso(row.created_at) !== undefined ? { createdAt: iso(row.created_at) } : {}),
    ...(iso(row.updated_at) !== undefined ? { updatedAt: iso(row.updated_at) } : {}),
  };
}

class PostgresTemplateRepository implements TemplateRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(template: RequirementTemplate): Promise<void> {
    await this.pool.query(
      `INSERT INTO requirement_template
         (id, code, name, version, stages, enabled, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8)
       ON CONFLICT (id) DO UPDATE SET
         code       = EXCLUDED.code,
         name       = EXCLUDED.name,
         version    = EXCLUDED.version,
         stages     = EXCLUDED.stages,
         enabled    = EXCLUDED.enabled,
         updated_at = EXCLUDED.updated_at`,
      [
        template.id,
        template.code,
        template.name,
        template.version,
        JSON.stringify(template.stages),
        template.enabled,
        template.createdAt ?? null,
        template.updatedAt ?? null,
      ],
    );
  }

  async get(id: string): Promise<RequirementTemplate | undefined> {
    const { rows } = await this.pool.query<RequirementTemplateRow>(
      `SELECT id, code, name, version, stages, enabled, created_at, updated_at
       FROM requirement_template WHERE id = $1`,
      [id],
    );
    return rows[0] === undefined ? undefined : rowToTemplate(rows[0]);
  }

  async list(enabledOnly = true): Promise<RequirementTemplate[]> {
    const where = enabledOnly ? 'WHERE enabled = true' : '';
    const { rows } = await this.pool.query<RequirementTemplateRow>(
      `SELECT id, code, name, version, stages, enabled, created_at, updated_at
       FROM requirement_template ${where} ORDER BY code, version`,
    );
    return rows.map(rowToTemplate);
  }
}

// ===========================================================================
// StageDocument（缺口②：人上传/粘贴，文档驱动 SDLC）
// ===========================================================================

interface StageDocumentRow {
  id: string;
  requirement_id: string;
  stage_id: string;
  title: string;
  content: string;
  content_type: StageDocument['contentType'];
  uploaded_by: string;
  uploaded_at: Date;
  version: string | null;
  doc_type: string | null;
  doc_key: string | null;
  doc_name: string | null;
}

const STAGE_DOCUMENT_COLUMNS =
  'id, requirement_id, stage_id, title, content, content_type, uploaded_by, uploaded_at, version, doc_type, doc_key, doc_name';

/** 行 → 领域对象：docType/docKey/docName 缺省回退（旧数据向后兼容）。 */
function rowToStageDocument(row: StageDocumentRow): StageDocument {
  return {
    id: row.id,
    requirementId: row.requirement_id,
    stageId: row.stage_id,
    title: row.title,
    content: row.content,
    contentType: row.content_type,
    uploadedBy: row.uploaded_by,
    uploadedAt: row.uploaded_at.toISOString(),
    ...(row.version != null ? { version: row.version } : {}),
    docType: row.doc_type ?? 'default',
    docKey: row.doc_key ?? row.id,
    docName: row.doc_name ?? row.title,
  };
}

class PostgresStageDocumentRepository implements StageDocumentRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(doc: StageDocument): Promise<void> {
    await this.pool.query(
      `INSERT INTO stage_document
         (id, requirement_id, stage_id, title, content, content_type, uploaded_by, uploaded_at, version, doc_type, doc_key, doc_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (id) DO UPDATE SET
         requirement_id = EXCLUDED.requirement_id,
         stage_id       = EXCLUDED.stage_id,
         title          = EXCLUDED.title,
         content        = EXCLUDED.content,
         content_type   = EXCLUDED.content_type,
         uploaded_by    = EXCLUDED.uploaded_by,
         uploaded_at    = EXCLUDED.uploaded_at,
         version        = EXCLUDED.version,
         doc_type       = EXCLUDED.doc_type,
         doc_key        = EXCLUDED.doc_key,
         doc_name       = EXCLUDED.doc_name`,
      [
        doc.id,
        doc.requirementId,
        doc.stageId,
        doc.title,
        doc.content,
        doc.contentType,
        doc.uploadedBy,
        new Date(doc.uploadedAt),
        doc.version ?? null,
        doc.docType ?? 'default',
        doc.docKey ?? doc.id,
        doc.docName ?? doc.title,
      ],
    );
  }

  async get(id: string): Promise<StageDocument | undefined> {
    const { rows } = await this.pool.query<StageDocumentRow>(
      `SELECT ${STAGE_DOCUMENT_COLUMNS} FROM stage_document WHERE id = $1`,
      [id],
    );
    return rows[0] === undefined ? undefined : rowToStageDocument(rows[0]);
  }

  async listByStage(requirementId: string, stageId: string): Promise<StageDocument[]> {
    const { rows } = await this.pool.query<StageDocumentRow>(
      `SELECT ${STAGE_DOCUMENT_COLUMNS} FROM stage_document
       WHERE requirement_id = $1 AND stage_id = $2
       ORDER BY uploaded_at DESC, id DESC`,
      [requirementId, stageId],
    );
    return rows.map(rowToStageDocument);
  }

  async latestByStage(requirementId: string, stageId: string): Promise<StageDocument | undefined> {
    const { rows } = await this.pool.query<StageDocumentRow>(
      `SELECT ${STAGE_DOCUMENT_COLUMNS} FROM stage_document
       WHERE requirement_id = $1 AND stage_id = $2
       ORDER BY uploaded_at DESC, id DESC
       LIMIT 1`,
      [requirementId, stageId],
    );
    return rows[0] === undefined ? undefined : rowToStageDocument(rows[0]);
  }
}

// ===========================================================================
// 换人审计（stage_reassignment_audit：append-only）
// ===========================================================================

interface ReassignmentAuditRow {
  id: string;
  requirement_id: string;
  stage_id: string;
  target: ReassignmentTarget;
  operator_id: string;
  from_user_id: string;
  to_user_id: string;
  reason: string;
  created_at: Date;
}

function rowToAudit(row: ReassignmentAuditRow): ReassignmentAudit {
  return {
    id: row.id,
    requirementId: row.requirement_id,
    stageId: row.stage_id,
    target: row.target,
    operatorId: row.operator_id,
    fromUserId: row.from_user_id,
    toUserId: row.to_user_id,
    reason: row.reason,
    createdAt: row.created_at.toISOString(),
  };
}

class PostgresReassignmentAuditRepository implements ReassignmentAuditRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(record: ReassignmentAudit): Promise<void> {
    await this.pool.query(
      `INSERT INTO stage_reassignment_audit
         (id, requirement_id, stage_id, target, operator_id, from_user_id, to_user_id, reason, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [record.id, record.requirementId, record.stageId, record.target, record.operatorId, record.fromUserId, record.toUserId, record.reason, record.createdAt],
    );
  }

  async listByRequirement(requirementId: string): Promise<ReassignmentAudit[]> {
    const r = await this.pool.query<ReassignmentAuditRow>(
      `SELECT * FROM stage_reassignment_audit WHERE requirement_id = $1 ORDER BY created_at`,
      [requirementId],
    );
    return r.rows.map(rowToAudit);
  }

  async listByStage(requirementId: string, stageId: string): Promise<ReassignmentAudit[]> {
    const r = await this.pool.query<ReassignmentAuditRow>(
      `SELECT * FROM stage_reassignment_audit WHERE requirement_id = $1 AND stage_id = $2 ORDER BY created_at`,
      [requirementId, stageId],
    );
    return r.rows.map(rowToAudit);
  }
}

// ===========================================================================
// 聚合工厂
// ===========================================================================

// ===========================================================================
// 身份与空间域（阶段 1）
// ===========================================================================

interface SpaceRow {
  id: string;
  name: string;
  type: Space['type'];
  owner_id: string | null;
  source_ref: string | null;
  status: Space['status'];
  created_at: Date | null;
  updated_at: Date | null;
}

const SPACE_COLUMNS = 'id, name, type, owner_id, source_ref, status, created_at, updated_at';

function rowToSpace(row: SpaceRow): Space {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    ...(row.owner_id != null ? { ownerId: row.owner_id } : {}),
    ...(row.source_ref != null ? { sourceRef: row.source_ref } : {}),
    status: row.status,
    ...(iso(row.created_at) !== undefined ? { createdAt: iso(row.created_at) } : {}),
    ...(iso(row.updated_at) !== undefined ? { updatedAt: iso(row.updated_at) } : {}),
  };
}

class PostgresSpaceRepository implements SpaceRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(space: Space): Promise<void> {
    await this.pool.query(
      `INSERT INTO space (${SPACE_COLUMNS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (id) DO UPDATE SET
         name=EXCLUDED.name, type=EXCLUDED.type, owner_id=EXCLUDED.owner_id,
         source_ref=EXCLUDED.source_ref, status=EXCLUDED.status, updated_at=EXCLUDED.updated_at`,
      [
        space.id, space.name, space.type, space.ownerId ?? null, space.sourceRef ?? null,
        space.status ?? 'active', space.createdAt ?? null, space.updatedAt ?? new Date().toISOString(),
      ],
    );
  }

  async get(id: string): Promise<Space | undefined> {
    const { rows } = await this.pool.query<SpaceRow>(
      `SELECT ${SPACE_COLUMNS} FROM space WHERE id=$1`, [id],
    );
    return rows[0] === undefined ? undefined : rowToSpace(rows[0]);
  }

  async getBySourceRef(sourceRef: string): Promise<Space | undefined> {
    const { rows } = await this.pool.query<SpaceRow>(
      `SELECT ${SPACE_COLUMNS} FROM space WHERE source_ref=$1`, [sourceRef],
    );
    return rows[0] === undefined ? undefined : rowToSpace(rows[0]);
  }

  async list(filter?: SpaceListFilter): Promise<Space[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.type !== undefined) { params.push(filter.type); clauses.push(`type=$${params.length}`); }
    if (filter?.status !== undefined) { params.push(filter.status); clauses.push(`status=$${params.length}`); }
    const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`;
    const { rows } = await this.pool.query<SpaceRow>(
      `SELECT ${SPACE_COLUMNS} FROM space${where}`, params,
    );
    return rows.map(rowToSpace);
  }

  async archive(id: string): Promise<void> {
    await this.pool.query(
      `UPDATE space SET status='archived', updated_at=$2 WHERE id=$1`,
      [id, new Date().toISOString()],
    );
  }
}

interface MembershipRow {
  id: string;
  user_id: string;
  space_id: string;
  role: Membership['role'];
  source: Membership['source'];
  expires_at: Date | null;
  created_at: Date | null;
  updated_at: Date | null;
}

const MEMBERSHIP_COLUMNS = 'id, user_id, space_id, role, source, expires_at, created_at, updated_at';

function rowToMembership(row: MembershipRow): Membership {
  return {
    id: row.id,
    userId: row.user_id,
    spaceId: row.space_id,
    role: row.role,
    source: row.source,
    ...(iso(row.expires_at) !== undefined ? { expiresAt: iso(row.expires_at) } : {}),
    ...(iso(row.created_at) !== undefined ? { createdAt: iso(row.created_at) } : {}),
    ...(iso(row.updated_at) !== undefined ? { updatedAt: iso(row.updated_at) } : {}),
  };
}

class PostgresMembershipRepository implements MembershipRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(member: Membership): Promise<void> {
    await this.pool.query(
      `INSERT INTO membership (${MEMBERSHIP_COLUMNS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (user_id, space_id, source) DO UPDATE SET
         role=EXCLUDED.role, expires_at=EXCLUDED.expires_at, updated_at=EXCLUDED.updated_at`,
      [
        member.id, member.userId, member.spaceId, member.role, member.source,
        member.expiresAt ?? null, member.createdAt ?? null, member.updatedAt ?? new Date().toISOString(),
      ],
    );
  }

  async get(id: string): Promise<Membership | undefined> {
    const { rows } = await this.pool.query<MembershipRow>(
      `SELECT ${MEMBERSHIP_COLUMNS} FROM membership WHERE id=$1`, [id],
    );
    return rows[0] === undefined ? undefined : rowToMembership(rows[0]);
  }

  async find(
    userId: string, spaceId: string, source: Membership['source'],
  ): Promise<Membership | undefined> {
    const { rows } = await this.pool.query<MembershipRow>(
      `SELECT ${MEMBERSHIP_COLUMNS} FROM membership WHERE user_id=$1 AND space_id=$2 AND source=$3`,
      [userId, spaceId, source],
    );
    return rows[0] === undefined ? undefined : rowToMembership(rows[0]);
  }

  async list(filter?: MembershipListFilter): Promise<Membership[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.userId !== undefined) { params.push(filter.userId); clauses.push(`user_id=$${params.length}`); }
    if (filter?.spaceId !== undefined) { params.push(filter.spaceId); clauses.push(`space_id=$${params.length}`); }
    if (filter?.source !== undefined) { params.push(filter.source); clauses.push(`source=$${params.length}`); }
    if (filter?.activeOnly === true) {
      clauses.push('(expires_at IS NULL OR expires_at > NOW())');
    }
    const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`;
    const { rows } = await this.pool.query<MembershipRow>(
      `SELECT ${MEMBERSHIP_COLUMNS} FROM membership${where}`, params,
    );
    return rows.map(rowToMembership);
  }

  async listByUser(userId: string, activeOnly = true): Promise<Membership[]> {
    return this.list({ userId, activeOnly });
  }

  async listBySpace(spaceId: string, source?: Membership['source']): Promise<Membership[]> {
    return this.list({ spaceId, source });
  }

  async remove(id: string): Promise<void> {
    await this.pool.query('DELETE FROM membership WHERE id=$1', [id]);
  }

  async removeByKey(userId: string, spaceId: string, source: Membership['source']): Promise<void> {
    await this.pool.query(
      'DELETE FROM membership WHERE user_id=$1 AND space_id=$2 AND source=$3',
      [userId, spaceId, source],
    );
  }
}

interface IdentityLinkRow {
  id: string;
  user_id: string;
  provider: IdentityProvider;
  external_id: string;
  attributes: Record<string, unknown> | null;
  created_at: Date | null;
  updated_at: Date | null;
}

const IDENTITY_LINK_COLUMNS = 'id, user_id, provider, external_id, attributes, created_at, updated_at';

function rowToIdentityLink(row: IdentityLinkRow): IdentityLink {
  return {
    id: row.id,
    userId: row.user_id,
    provider: row.provider,
    externalId: row.external_id,
    ...(row.attributes != null ? { attributes: row.attributes } : {}),
    ...(iso(row.created_at) !== undefined ? { createdAt: iso(row.created_at) } : {}),
    ...(iso(row.updated_at) !== undefined ? { updatedAt: iso(row.updated_at) } : {}),
  };
}

class PostgresIdentityLinkRepository implements IdentityLinkRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(link: IdentityLink): Promise<void> {
    await this.pool.query(
      `INSERT INTO identity_link (${IDENTITY_LINK_COLUMNS}) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (provider, external_id) DO UPDATE SET
         user_id=EXCLUDED.user_id, attributes=EXCLUDED.attributes, updated_at=EXCLUDED.updated_at`,
      [
        link.id, link.userId, link.provider, link.externalId,
        link.attributes === undefined ? null : JSON.stringify(link.attributes),
        link.createdAt ?? null, link.updatedAt ?? new Date().toISOString(),
      ],
    );
  }

  async get(id: string): Promise<IdentityLink | undefined> {
    const { rows } = await this.pool.query<IdentityLinkRow>(
      `SELECT ${IDENTITY_LINK_COLUMNS} FROM identity_link WHERE id=$1`, [id],
    );
    return rows[0] === undefined ? undefined : rowToIdentityLink(rows[0]);
  }

  async getByExternal(provider: IdentityProvider, externalId: string): Promise<IdentityLink | undefined> {
    const { rows } = await this.pool.query<IdentityLinkRow>(
      `SELECT ${IDENTITY_LINK_COLUMNS} FROM identity_link WHERE provider=$1 AND external_id=$2`,
      [provider, externalId],
    );
    return rows[0] === undefined ? undefined : rowToIdentityLink(rows[0]);
  }

  async listByUser(userId: string): Promise<IdentityLink[]> {
    const { rows } = await this.pool.query<IdentityLinkRow>(
      `SELECT ${IDENTITY_LINK_COLUMNS} FROM identity_link WHERE user_id=$1`, [userId],
    );
    return rows.map(rowToIdentityLink);
  }

  async remove(id: string): Promise<void> {
    await this.pool.query('DELETE FROM identity_link WHERE id=$1', [id]);
  }
}

interface ChangeRequestRow {
  id: string; kind: ChangeRequest['kind']; provider: string; source_ref: string | null;
  disappeared_space_ids: unknown[]; member_moves: unknown | null; affected_data: unknown | null;
  status: ChangeRequestStatus; resolution: ChangeRequest['resolution'] | null;
  created_at: Date; updated_at: Date | null;
}
const CR_COLUMNS = 'id, kind, provider, source_ref, disappeared_space_ids, member_moves, affected_data, status, resolution, created_at, updated_at';
function rowToChangeRequest(r: ChangeRequestRow): ChangeRequest {
  return {
    id: r.id, kind: r.kind, provider: r.provider,
    ...(r.source_ref != null ? { sourceRef: r.source_ref } : {}),
    disappearedSpaceIds: r.disappeared_space_ids as string[],
    ...(r.member_moves != null ? { memberMoves: r.member_moves as ChangeRequest['memberMoves'] } : {}),
    ...(r.affected_data != null ? { affectedData: r.affected_data as ChangeRequest['affectedData'] } : {}),
    status: r.status,
    ...(r.resolution != null ? { resolution: r.resolution } : {}),
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    ...(iso(r.updated_at) !== undefined ? { updatedAt: iso(r.updated_at) } : {}),
  };
}
class PostgresChangeRequestRepository implements ChangeRequestRepository {
  constructor(private readonly pool: pg.Pool) {}
  async save(cr: ChangeRequest): Promise<void> {
    await this.pool.query(
      `INSERT INTO change_request (${CR_COLUMNS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status, resolution=EXCLUDED.resolution, updated_at=EXCLUDED.updated_at`,
      [cr.id, cr.kind, cr.provider, cr.sourceRef ?? null, JSON.stringify(cr.disappearedSpaceIds),
       jsonOrNull(cr.memberMoves), jsonOrNull(cr.affectedData), cr.status, jsonOrNull(cr.resolution),
       cr.createdAt, new Date().toISOString()],
    );
  }
  async get(id: string): Promise<ChangeRequest | undefined> {
    const { rows } = await this.pool.query<ChangeRequestRow>(`SELECT ${CR_COLUMNS} FROM change_request WHERE id=$1`, [id]);
    return rows[0] === undefined ? undefined : rowToChangeRequest(rows[0]);
  }
  async list(status?: ChangeRequestStatus): Promise<ChangeRequest[]> {
    const { rows } = await this.pool.query<ChangeRequestRow>(
      `SELECT ${CR_COLUMNS} FROM change_request${status === undefined ? '' : ' WHERE status=$1'} ORDER BY created_at DESC`,
      status === undefined ? [] : [status],
    );
    return rows.map(rowToChangeRequest);
  }
  async confirm(id: string, resolution: NonNullable<ChangeRequest['resolution']>): Promise<ChangeRequest> {
    await this.pool.query(
      `UPDATE change_request SET status='confirmed', resolution=$2, updated_at=$3 WHERE id=$1`,
      [id, JSON.stringify(resolution), new Date().toISOString()],
    );
    const updated = await this.get(id);
    if (updated === undefined) throw new Error(`变更单不存在: ${id}`);
    return updated;
  }
  async reject(id: string): Promise<void> {
    await this.pool.query(
      `UPDATE change_request SET status='rejected', updated_at=$2 WHERE id=$1`,
      [id, new Date().toISOString()],
    );
  }
}

export class PostgresOrgRepository implements OrgRepository {
  readonly users: UserRepository;
  readonly teams: TeamRepository;
  readonly members: TeamMemberRepository;
  readonly requirements: RequirementRepository;
  readonly stageAssignments: StageAssignmentRepository;
  readonly approvals: ApprovalRepository;
  readonly templates: TemplateRepository;
  readonly approvalTickets: ApprovalTicketRepository;
  readonly stageDocuments: StageDocumentRepository;
  readonly reassignmentAudits: ReassignmentAuditRepository;
  readonly spaces: SpaceRepository;
  readonly memberships: MembershipRepository;
  readonly identityLinks: IdentityLinkRepository;
  readonly changeRequests: ChangeRequestRepository;

  private readonly pool: pg.Pool;
  private readonly ownsPool: boolean;

  constructor(poolOrConfig?: PostgresOrgRepositoryOptions) {
    if (isPgPool(poolOrConfig)) {
      this.pool = poolOrConfig;
      this.ownsPool = false;
    } else {
      const connectionString = resolveConnectionString(poolOrConfig);
      const config: pg.PoolConfig =
        typeof poolOrConfig === 'object' && poolOrConfig !== null
          ? { ...poolOrConfig, connectionString }
          : { connectionString };
      this.pool = new pg.Pool(config);
      this.ownsPool = true;
    }
    this.users = new PostgresUserRepository(this.pool);
    this.teams = new PostgresTeamRepository(this.pool);
    this.members = new PostgresTeamMemberRepository(this.pool);
    this.requirements = new PostgresRequirementRepository(this.pool);
    this.stageAssignments = new PostgresStageAssignmentRepository(this.pool);
    this.approvals = new PostgresApprovalRepository(this.pool);
    this.templates = new PostgresTemplateRepository(this.pool);
    this.approvalTickets = new PostgresApprovalTicketRepository(this.pool);
    this.stageDocuments = new PostgresStageDocumentRepository(this.pool);
    this.reassignmentAudits = new PostgresReassignmentAuditRepository(this.pool);
    this.spaces = new PostgresSpaceRepository(this.pool);
    this.memberships = new PostgresMembershipRepository(this.pool);
    this.identityLinks = new PostgresIdentityLinkRepository(this.pool);
    this.changeRequests = new PostgresChangeRequestRepository(this.pool);
  }

  /** 幂等建表入口（组合根启动时调用）。 */
  async ensureSchema(): Promise<void> {
    await ensureOrgSchema(this.pool);
  }

  async close(): Promise<void> {
    if (this.ownsPool) {
      await this.pool.end();
    }
  }
}
