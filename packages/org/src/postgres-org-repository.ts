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
  OrgRepository,
  RequirementListFilter,
  RequirementRepository,
  StageAssignmentRepository,
  TeamMemberRepository,
  TeamRepository,
  TemplateRepository,
  UserRepository,
} from './org-repository.js';
import type {
  ApprovalLog,
  Requirement,
  RequirementTemplate,
  RequirementTemplateStage,
  StageAssignment,
  Team,
  TeamMember,
  User,
} from './types.js';

const DEFAULT_DATABASE_URL = 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc';

/** 构造入参：注入的 Pool，或连接串 / PoolConfig（此时自建 Pool） */
export type PostgresOrgRepositoryOptions = pg.Pool | pg.PoolConfig | string;

/** 幂等建表（DDL 真源：src/sql/001-org.sql）。 */
export async function ensureOrgSchema(pool: pg.Pool): Promise<void> {
  const ddl = readFileSync(new URL('./sql/001-org.sql', import.meta.url), 'utf8');
  await pool.query(ddl);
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
  created_at: Date | null;
  updated_at: Date | null;
}

const USER_COLUMNS =
  'id, username, password_hash, dingtalk_union_id, dingtalk_user_id, name, avatar, auth_source, status, created_at, updated_at';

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
    ...(iso(row.created_at) !== undefined ? { createdAt: iso(row.created_at) } : {}),
    ...(iso(row.updated_at) !== undefined ? { updatedAt: iso(row.updated_at) } : {}),
  };
}

class PostgresUserRepository implements UserRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(user: User): Promise<void> {
    await this.pool.query(
      `INSERT INTO sys_user
         (id, username, password_hash, dingtalk_union_id, dingtalk_user_id, name, avatar, auth_source, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (id) DO UPDATE SET
         username          = EXCLUDED.username,
         password_hash     = EXCLUDED.password_hash,
         dingtalk_union_id = EXCLUDED.dingtalk_union_id,
         dingtalk_user_id  = EXCLUDED.dingtalk_user_id,
         name              = EXCLUDED.name,
         avatar            = EXCLUDED.avatar,
         auth_source       = EXCLUDED.auth_source,
         status            = EXCLUDED.status,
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

  async getByUsername(username: string): Promise<User | undefined> {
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
  created_at: Date | null;
  updated_at: Date | null;
}

function rowToTeam(row: TeamRow): Team {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    ...(row.description != null ? { description: row.description } : {}),
    ...(iso(row.created_at) !== undefined ? { createdAt: iso(row.created_at) } : {}),
    ...(iso(row.updated_at) !== undefined ? { updatedAt: iso(row.updated_at) } : {}),
  };
}

class PostgresTeamRepository implements TeamRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(team: Team): Promise<void> {
    await this.pool.query(
      `INSERT INTO team (id, code, name, description, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE SET
         code        = EXCLUDED.code,
         name        = EXCLUDED.name,
         description = EXCLUDED.description,
         updated_at  = EXCLUDED.updated_at`,
      [team.id, team.code, team.name, team.description ?? null, team.createdAt ?? null, team.updatedAt ?? null],
    );
  }

  async get(id: string): Promise<Team | undefined> {
    const { rows } = await this.pool.query<TeamRow>(
      `SELECT id, code, name, description, created_at, updated_at FROM team WHERE id = $1`,
      [id],
    );
    return rows[0] === undefined ? undefined : rowToTeam(rows[0]);
  }

  async getByCode(code: string): Promise<Team | undefined> {
    const { rows } = await this.pool.query<TeamRow>(
      `SELECT id, code, name, description, created_at, updated_at FROM team WHERE code = $1`,
      [code],
    );
    return rows[0] === undefined ? undefined : rowToTeam(rows[0]);
  }

  async list(): Promise<Team[]> {
    const { rows } = await this.pool.query<TeamRow>(
      `SELECT id, code, name, description, created_at, updated_at FROM team ORDER BY code`,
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
  created_at: Date | null;
}

function rowToMember(row: TeamMemberRow): TeamMember {
  return {
    id: row.id,
    teamId: row.team_id,
    userId: row.user_id,
    role: row.role,
    ...(iso(row.created_at) !== undefined ? { createdAt: iso(row.created_at) } : {}),
  };
}

class PostgresTeamMemberRepository implements TeamMemberRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(member: TeamMember): Promise<void> {
    await this.pool.query(
      `INSERT INTO team_member (id, team_id, user_id, role, created_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (team_id, user_id) DO UPDATE SET
         role       = EXCLUDED.role,
         created_at = EXCLUDED.created_at`,
      [member.id, member.teamId, member.userId, member.role, member.createdAt ?? null],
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
      `SELECT id, team_id, user_id, role, created_at FROM team_member WHERE team_id = $1`,
      [teamId],
    );
    return rows.map(rowToMember);
  }

  async listByUser(userId: string): Promise<TeamMember[]> {
    const { rows } = await this.pool.query<TeamMemberRow>(
      `SELECT id, team_id, user_id, role, created_at FROM team_member WHERE user_id = $1`,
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
  team_id: string;
  owner_id: string;
  priority: string | null;
  due_date: string | null;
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
    teamId: row.team_id,
    ownerId: row.owner_id,
    ...(row.priority != null ? { priority: row.priority } : {}),
    ...(row.due_date != null ? { dueDate: row.due_date } : {}),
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
  'id, project_id, title, description, team_id, owner_id, priority, due_date, lifecycle, current_stage, template_ref_id, template_ref_version, created_by, created_at, updated_at';

class PostgresRequirementRepository {
  constructor(private readonly pool: pg.Pool) {}

  async save(req: Requirement): Promise<void> {
    await this.pool.query(
      `INSERT INTO requirement
         (id, project_id, title, description, team_id, owner_id, priority, due_date, lifecycle,
          current_stage, template_ref_id, template_ref_version, created_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (id) DO UPDATE SET
         project_id           = EXCLUDED.project_id,
         title                = EXCLUDED.title,
         description          = EXCLUDED.description,
         team_id              = EXCLUDED.team_id,
         owner_id             = EXCLUDED.owner_id,
         priority             = EXCLUDED.priority,
         due_date             = EXCLUDED.due_date,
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
        req.teamId,
        req.ownerId,
        req.priority ?? null,
        req.dueDate ?? null,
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
    const { rows } = await this.pool.query<RequirementRow>(
      `SELECT ${REQUIREMENT_COLUMNS} FROM requirement ${where} ORDER BY created_at DESC`,
      params,
    );
    return rows.map(rowToRequirement);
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
// 聚合工厂
// ===========================================================================

export class PostgresOrgRepository implements OrgRepository {
  readonly users: UserRepository;
  readonly teams: TeamRepository;
  readonly members: TeamMemberRepository;
  readonly requirements: RequirementRepository;
  readonly stageAssignments: StageAssignmentRepository;
  readonly approvals: ApprovalRepository;
  readonly templates: TemplateRepository;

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
