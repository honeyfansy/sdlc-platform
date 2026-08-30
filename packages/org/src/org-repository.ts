/**
 * @dlc/org — 组织与需求管理域仓储接口（抽象接缝）。
 *
 * 与 @dlc/contracts-internal 同一模式：抽象接口 + InMemory/Postgres 双实现，
 * 组合根（@dlc/api）注入真实实现。纯 TS，不跨语言边界。
 */
import type {
  ApprovalLog,
  ApprovalTicket,
  ApprovalTicketDecision,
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
  ApprovalTicket,
  ApprovalTicketDecision,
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
// 高危操作审批单（G-15，WBS 7.2/5.6：待批队列 + 异步审批 + 审计记录）
// ===========================================================================

export interface ApprovalTicketListFilter {
  /** 按状态过滤（待批队列 = { status: 'pending' }） */
  status?: ApprovalTicket['status'];
  /** 按需求过滤 */
  requirementId?: string;
  /** 待我审批：approverIds 包含该审批人 */
  approverId?: string;
}

export interface ApprovalTicketRepository {
  save(ticket: ApprovalTicket): Promise<void>;
  get(id: string): Promise<ApprovalTicket | undefined>;
  list(filter?: ApprovalTicketListFilter): Promise<ApprovalTicket[]>;
  /**
   * 异步审批：仅 status='pending' 可裁决（approve → approved / reject → rejected），
   * 写入 decision/comment/decidedAt 并返回更新后的审批单；
   * 终态再裁决抛 ApprovalTicketStateError，不存在抛 Error（路由层已预检 404）。
   */
  decide(id: string, decision: ApprovalTicketDecision): Promise<ApprovalTicket>;
}

/** 审批单状态机冲突（非 pending 裁决；终态不可变更）。 */
export class ApprovalTicketStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApprovalTicketStateError';
  }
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
  approvalTickets: ApprovalTicketRepository;
}
