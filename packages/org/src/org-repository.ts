/**
 * @dlc/org — 组织与需求管理域仓储接口（抽象接缝）。
 *
 * 与 @dlc/contracts-internal 同一模式：抽象接口 + InMemory/Postgres 双实现，
 * 组合根（@dlc/api）注入真实实现。纯 TS，不跨语言边界。
 */
import type {
  ApprovalLog,
  Requirement,
  RequirementTemplate,
  StageAssignment,
  Team,
  TeamMember,
  User,
} from './types.js';

// 下游（inmemory/postgres/api）需要这些数据模型类型，从本模块 re-export 统一入口。
export type {
  ApprovalLog,
  Requirement,
  RequirementTemplate,
  RequirementTemplateStage,
  StageAssignment,
  Team,
  TeamMember,
  User,
} from './types.js';

// ===========================================================================
// 用户
// ===========================================================================

export interface UserRepository {
  save(user: User): Promise<void>;
  get(id: string): Promise<User | undefined>;
  getByUnionId(unionId: string): Promise<User | undefined>;
  getByUsername(username: string): Promise<User | undefined>;
  list(): Promise<User[]>;
}

// ===========================================================================
// 团队
// ===========================================================================

export interface TeamRepository {
  save(team: Team): Promise<void>;
  get(id: string): Promise<Team | undefined>;
  getByCode(code: string): Promise<Team | undefined>;
  list(): Promise<Team[]>;
}

// ===========================================================================
// 团队成员（多对多，支持借调）
// ===========================================================================

export interface TeamMemberRepository {
  save(member: TeamMember): Promise<void>;
  remove(teamId: string, userId: string): Promise<void>;
  listByTeam(teamId: string): Promise<TeamMember[]>;
  listByUser(userId: string): Promise<TeamMember[]>;
}

// ===========================================================================
// 需求
// ===========================================================================

export interface RequirementListFilter {
  /** 按团队过滤（团队数据隔离的基础） */
  teamId?: string;
  lifecycle?: Requirement['lifecycle'];
}

export interface RequirementRepository {
  save(req: Requirement): Promise<void>;
  get(id: string): Promise<Requirement | undefined>;
  getByProjectId(projectId: string): Promise<Requirement | undefined>;
  list(filter?: RequirementListFilter): Promise<Requirement[]>;
}

// ===========================================================================
// 阶段分配
// ===========================================================================

export interface StageAssignmentRepository {
  save(assignment: StageAssignment): Promise<void>;
  listByRequirement(requirementId: string): Promise<StageAssignment[]>;
}

// ===========================================================================
// 审批记录（每阶段每个审批人一次裁决，全票通过才放行）
// ===========================================================================

export interface ApprovalRepository {
  save(log: ApprovalLog): Promise<void>;
  listByRequirement(requirementId: string): Promise<ApprovalLog[]>;
}

// ===========================================================================
// 流程模板（可定制：阶段 + 审批开关，不含人）
// ===========================================================================

export interface TemplateRepository {
  save(template: RequirementTemplate): Promise<void>;
  get(id: string): Promise<RequirementTemplate | undefined>;
  list(enabledOnly?: boolean): Promise<RequirementTemplate[]>;
}

// ===========================================================================
// 聚合（组合根一次注入）
// ===========================================================================

export interface OrgRepository {
  users: UserRepository;
  teams: TeamRepository;
  members: TeamMemberRepository;
  requirements: RequirementRepository;
  stageAssignments: StageAssignmentRepository;
  approvals: ApprovalRepository;
  templates: TemplateRepository;
}
