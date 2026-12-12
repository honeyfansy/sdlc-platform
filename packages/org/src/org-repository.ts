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
  ChangeRequest,
  ChangeRequestStatus,
  IdentityLink,
  IdentityProvider,
  Membership,
  ReassignmentAudit,
  Requirement,
  RequirementTemplate,
  Space,
  SpaceStatus,
  StageAssignment,
  StageDocument,
  Team,
  TeamMember,
  User,
} from './types.js';

// 下游（inmemory/postgres/api）需要这些数据模型类型，从本模块 re-export 统一入口。
export type {
  ApprovalLog,
  ApprovalRule,
  ApprovalTicket,
  ApprovalTicketDecision,
  ApprovalTicketVote,
  ChangeRequest,
  ChangeRequestStatus,
  IdentityLink,
  IdentityProvider,
  Membership,
  MembershipRole,
  MembershipSource,
  ReassignmentAudit,
  ReassignmentTarget,
  Requirement,
  RequirementTemplate,
  RequirementTemplateStage,
  Space,
  SpaceStatus,
  SpaceType,
  StageAssignment,
  StageDocument,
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
  /**
   * 按用户名查用户。用户名唯一性已收窄到 auth_source='local'（自建/钉钉同名可并存），
   * 故调用方可传 opts.authSource 精确限定来源（如本地登录只认 local）；
   * 不传则跨来源返回第一个命中（原语义：查所有）。
   */
  getByUsername(
    username: string,
    opts?: { authSource?: User['authSource'] },
  ): Promise<User | undefined>;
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
  /**
   * 按上级团队过滤（团队最多两级，树形选择/树形端点数据源）：
   * parentId 为空/未传 → 一级团队（parent_id 为空）；传 parentId → 其下的二级团队。
   */
  listByParent(parentId?: string): Promise<Team[]>;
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
  /** 服务端分页：条数上限（缺省全量）。 */
  limit?: number;
  /** 服务端分页：偏移（缺省 0）。 */
  offset?: number;
}

export interface RequirementRepository {
  save(req: Requirement): Promise<void>;
  get(id: string): Promise<Requirement | undefined>;
  getByProjectId(projectId: string): Promise<Requirement | undefined>;
  list(filter?: RequirementListFilter): Promise<Requirement[]>;
  /** 命中数（分页 total；与 list 同过滤，不含 limit/offset）。 */
  count(filter?: RequirementListFilter): Promise<number>;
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
  /** 服务端分页：条数上限（缺省全量）。 */
  limit?: number;
  /** 服务端分页：偏移（缺省 0）。 */
  offset?: number;
}

/**
 * 裁决定案回调（#9 高危审批单裁决 → 执行联动）：仅当本次裁决使审批单进入终态
 * （approved / rejected）时调用，入参为（定案后的审批单, 本次裁决入参）。
 * 异步执行；失败由 runDecisionHook 旁路记日志，不阻断裁决落库。
 */
export type ApprovalTicketDecisionHook = (
  ticket: ApprovalTicket,
  decision: ApprovalTicketDecision,
) => Promise<void>;

export interface ApprovalTicketRepository {
  save(ticket: ApprovalTicket): Promise<void>;
  get(id: string): Promise<ApprovalTicket | undefined>;
  list(filter?: ApprovalTicketListFilter): Promise<ApprovalTicket[]>;
  /** 命中数（分页 total；与 list 同过滤，不含 limit/offset）。 */
  count(filter?: ApprovalTicketListFilter): Promise<number>;
  /**
   * 异步审批：仅 status='pending' 可裁决（approve → approved / reject → rejected），
   * 写入 decision/comment/decidedAt 并返回更新后的审批单；
   * 终态再裁决抛 ApprovalTicketStateError，不存在抛 Error（路由层已预检 404）。
   *
   * @param onDecision #9 可选定案回调（缺省 no-op，向后兼容）：定案后调用，见
   *   ApprovalTicketDecisionHook；失败旁路记日志不阻断裁决落库（见 runDecisionHook）。
   */
  decide(
    id: string,
    decision: ApprovalTicketDecision,
    onDecision?: ApprovalTicketDecisionHook,
  ): Promise<ApprovalTicket>;
}

/** 审批单状态机冲突（非 pending 裁决；终态不可变更）。 */
export class ApprovalTicketStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApprovalTicketStateError';
  }
}

/**
 * #9 执行裁决定案回调（InMemory/Postgres 双实现 decide 共用）：
 * 回调失败旁路——异常只记日志，不阻断裁决落库（decide 在调用前已完成持久化）。
 */
export async function runDecisionHook(
  onDecision: ApprovalTicketDecisionHook | undefined,
  ticket: ApprovalTicket,
  decision: ApprovalTicketDecision,
): Promise<void> {
  if (onDecision === undefined) return; // 缺省 no-op（向后兼容）
  try {
    await onDecision(ticket, decision);
  } catch (err) {
    console.error(
      `[org] 审批单定案回调失败（id=${ticket.id}, status=${ticket.status}），裁决已落库，联动旁路:`,
      err,
    );
  }
}

// ===========================================================================
// 阶段文档（缺口②：人上传/粘贴，文档驱动 SDLC）
// ===========================================================================

export interface StageDocumentRepository {
  /** 保存一条阶段文档（追加式历史：每次上传/粘贴一条新记录）。 */
  save(doc: StageDocument): Promise<void>;
  get(id: string): Promise<StageDocument | undefined>;
  /** 某需求某阶段的全部文档历史（新→旧）。 */
  listByStage(requirementId: string, stageId: string): Promise<StageDocument[]>;
  /** 某需求某阶段的最新文档（uploadedAt 最大；无 → undefined）。 */
  latestByStage(requirementId: string, stageId: string): Promise<StageDocument | undefined>;
}

// ===========================================================================
// 换人审计（append-only；每次换人一条，不额外走审批）
// ===========================================================================

export interface ReassignmentAuditRepository {
  save(record: ReassignmentAudit): Promise<void>;
  listByRequirement(requirementId: string): Promise<ReassignmentAudit[]>;
  listByStage(requirementId: string, stageId: string): Promise<ReassignmentAudit[]>;
}

// ===========================================================================
// 身份与空间域（阶段 1）
// ===========================================================================

export interface SpaceListFilter {
  type?: Space['type'];
  status?: Space['status'];
}

export interface SpaceRepository {
  save(space: Space): Promise<void>;
  get(id: string): Promise<Space | undefined>;
  /** 按外部 stable id 查（实体组织同步幂等锚点） */
  getBySourceRef(sourceRef: string): Promise<Space | undefined>;
  list(filter?: SpaceListFilter): Promise<Space[]>;
  /** 归档（不物理删除）：status=archived */
  archive(id: string): Promise<void>;
}

export interface MembershipListFilter {
  userId?: string;
  spaceId?: string;
  source?: Membership['source'];
  /** 仅未过期（expiresAt 为空或晚于 now） */
  activeOnly?: boolean;
}

export interface MembershipRepository {
  save(member: Membership): Promise<void>;
  get(id: string): Promise<Membership | undefined>;
  /** 按 (userId, spaceId, source) 查唯一记录 */
  find(userId: string, spaceId: string, source: Membership['source']): Promise<Membership | undefined>;
  list(filter?: MembershipListFilter): Promise<Membership[]>;
  /** 按主体查全部有效资格（判定入口） */
  listByUser(userId: string, activeOnly?: boolean): Promise<Membership[]>;
  /** 按 space + 来源查（同步器只动 hr_sync） */
  listBySpace(spaceId: string, source?: Membership['source']): Promise<Membership[]>;
  remove(id: string): Promise<void>;
  /** 按 (userId, spaceId, source) 删除（同步幂等） */
  removeByKey(userId: string, spaceId: string, source: Membership['source']): Promise<void>;
}

export interface IdentityLinkRepository {
  save(link: IdentityLink): Promise<void>;
  get(id: string): Promise<IdentityLink | undefined>;
  /** 按外部账号查（同步幂等锚点） */
  getByExternal(provider: IdentityProvider, externalId: string): Promise<IdentityLink | undefined>;
  /** 按内部主体查全部外部身份 */
  listByUser(userId: string): Promise<IdentityLink[]>;
  remove(id: string): Promise<void>;
}

// ===========================================================================
// 组织同步变更单（阶段 5）
// ===========================================================================

export interface ChangeRequestRepository {
  save(req: ChangeRequest): Promise<void>;
  get(id: string): Promise<ChangeRequest | undefined>;
  list(status?: ChangeRequestStatus): Promise<ChangeRequest[]>;
  /** 人工确认：写 resolution 与 status=confirmed；页面只提交结果 */
  confirm(id: string, resolution: NonNullable<ChangeRequest['resolution']>): Promise<ChangeRequest>;
  /** 驳回变更单 */
  reject(id: string): Promise<void>;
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
  stageDocuments: StageDocumentRepository;
  reassignmentAudits: ReassignmentAuditRepository;
  spaces: SpaceRepository;
  memberships: MembershipRepository;
  identityLinks: IdentityLinkRepository;
  changeRequests: ChangeRequestRepository;
}
