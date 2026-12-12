/**
 * @dlc/org — 组织与需求管理域的数据模型（应用层业务域，纯 TS 类型）。
 *
 * 需求澄清结论（Grill Me 收敛）：
 *  - 需求即项目：requirement.projectId 即 flowEngine 的 projectId，一个需求跑一条 5 阶段流程；
 *  - 团队多对多成员：一个人可属多个团队（借调 = 临时加入另一团队）；
 *  - 流程模板只管"阶段 + 审批开关 + 门禁规范"，不含具体人；建需求时选模板带出阶段、
 *    再从钉钉同步的成员里给每阶段选「多人负责人 + 多人审批人」；
 *  - 多人确认规则 = 全部通过才流转（非任一人）；
 *  - 需求整体状态用 currentStage（当前阶段）+ lifecycle（终态）表达，不单设"待确认"需求态。
 */

export type AuthSource = 'local' | 'dingtalk';
export type UserStatus = 'active' | 'disabled';
export type TeamRole = 'lead' | 'member';
/** 需求生命周期：draft(新建未启动) → active(进行中，看 currentStage) → done → archived；cancelled 异常终态 */
export type RequirementLifecycle = 'draft' | 'active' | 'done' | 'archived' | 'cancelled';

/** 用户（自用户体系 + 钉钉-ready：本地账号有 username/passwordHash，钉钉账号有 unionId） */
export interface User {
  id: string;
  /**
   * 登录名。自建账号必填；钉钉账号在拿到邮箱时也填（email @ 前缀派生，如
   * fansy.li@pkfare.com → fansy.li）。唯一性 = 「用户名 + 登录来源 + 第三方账号 id」：
   * username 仅在 auth_source='local' 内唯一（自建 fansy.li 与钉钉 fansy.li 可并存）。
   */
  username?: string;
  /** 本地账号密码哈希（scrypt salt:hash；钉钉账号为空） */
  passwordHash?: string;
  /** 钉钉 unionId（跨应用唯一；本地账号为空） */
  dingtalkUnionId?: string;
  /** 钉钉企业内 userId（本地账号为空） */
  dingtalkUserId?: string;
  name: string;
  avatar?: string;
  /** 登录来源：local=自建账号 / dingtalk=钉钉（第三方账号） */
  authSource: AuthSource;
  status: UserStatus;
  /** 平台超管；缺省 false */
  isGlobalAdmin?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

/** 团队（机票团队 / 酒店团队…；最多两级：一级团队 → 二级小团队） */
export interface Team {
  id: string;
  /** 团队编码（如 flight / hotel，唯一） */
  code: string;
  name: string;
  description?: string;
  /** 上级团队 id（一级团队无/空；最多两级，二级团队的 parentId 指向一级团队） */
  parentId?: string;
  /** 该团队挂载的 flow 模板引用（一级团队挂默认模板，二级团队可覆盖成自己一套；空 = 继承上级/默认） */
  templateRefId?: string;
  templateRefVersion?: string;
  createdAt?: string;
  updatedAt?: string;
}

/** 团队成员（多对多；role 区分团队负责人 / 普通成员；借调 = 加一条记录） */
export interface TeamMember {
  id: string;
  teamId: string;
  userId: string;
  role: TeamRole;
  /** 子管理员；lead 隐式，此列仅用于 lead 委派的普通成员 */
  subAdmin?: boolean;
  /** 职能角色（#10 RACI 审批推导用：product / architect / tech-lead / test-lead；可空 = 未标注） */
  functionalRole?: string;
  createdAt?: string;
}

/** 需求（= 项目） */
export interface Requirement {
  id: string;
  /** 需求 ID / 项目 ID（flowEngine projectId，唯一） */
  projectId: string;
  title: string;
  description?: string;
  /** 可选：无团队的需求（创建时只选模板、不选团队） */
  teamId?: string;
  /** 需求负责人（全生命周期 1 人） */
  ownerId: string;
  /** 优先级（高/中/低，自由文本） */
  priority?: string;
  /** 期望日期 YYYY-MM-DD */
  dueDate?: string;
  /** MAXIMUM IMPACT 高影响需求标注（WBS 4.4：大需求重点标出） */
  maxImpact?: boolean;
  lifecycle: RequirementLifecycle;
  /** 当前阶段 key（active 时表示进行到哪个阶段；draft 时为空） */
  currentStage?: string;
  templateRefId: string;
  templateRefVersion: string;
  createdBy?: string;
  createdAt?: string;
  updatedAt?: string;
}

/** 需求 × 阶段的负责人/审批人分配（建需求时实例化；ownerIds 必填、approverIds 可空=不审批） */
export interface StageAssignment {
  id: string;
  requirementId: string;
  stageId: string;
  /** 阶段负责人（多人，全部确认才流转） */
  ownerIds: string[];
  /** 阶段审批人（多人，可空 = 该阶段不审批；全部通过才流转） */
  approverIds: string[];
  /** 机器阶段是否要人 review（开关；文档型阶段由 approverIds 非空决定） */
  reviewRequired: boolean;
  createdAt?: string;
  updatedAt?: string;
}

/** 审批决策（对应 flowEngine submitDecision 的 approve/reject/request-changes） */
export type ApprovalDecision = 'approve' | 'reject' | 'request-changes';

/** 单个审批人的一次裁决（每人每阶段唯一，全票通过才放行） */
export interface ApprovalLog {
  id: string;
  requirementId: string;
  stageId: string;
  approverId: string;
  decision: ApprovalDecision;
  comment?: string;
  createdAt?: string;
}

/** 流程模板里的一个阶段定义（不含具体人，只描述流程与审批开关） */
export interface RequirementTemplateStage {
  stageId: string;
  /** 该阶段默认是否要审批（建需求时带出，可改） */
  approvalRequired: boolean;
  /** 机器阶段是否要人 review（建需求时带出，可改） */
  reviewRequired: boolean;
}

/** 流程模板（可定制：阶段列表 + 每阶段审批开关；不含具体人） */
export interface RequirementTemplate {
  id: string;
  code: string;
  name: string;
  version: string;
  stages: RequirementTemplateStage[];
  enabled: boolean;
  createdAt?: string;
  updatedAt?: string;
}

// ===========================================================================
// G-15 高危操作审批单（WBS 7.2/5.6：待批队列 + 异步审批 + 审计记录）
// ===========================================================================

/** 高危操作风险等级：high（高风险）/ critical（致命风险，如删除生产数据） */
export type ApprovalTicketRisk = 'high' | 'critical';

/** 审批单状态：pending（待批）→ approved / rejected（终态），单向流转不可回退 */
export type ApprovalTicketStatus = 'pending' | 'approved' | 'rejected';

/** 多审批人定案规则（#11）：any=任一裁决即定案（缺省，向后兼容）；majority=过半 approve 通过；unanimous=全票 approve 通过 */
export type ApprovalRule = 'any' | 'majority' | 'unanimous';

/** 单个审批人的一次投票（#11 多审批人语义，approvals 数组元素；整单即审计记录） */
export interface ApprovalTicketVote {
  approverId: string;
  decision: 'approve' | 'reject';
  comment?: string;
  decidedAt: string;
}

/**
 * 高危操作审批单：AI 产物合并/发布/删除、依赖源变更等高风险操作需人工异步审批。
 *
 * 语义（MVP，G-15 / WBS 7.2/5.6；#11 多审批人）：
 *  - 创建即 pending，进入待批队列；审批异步进行，不阻塞流程执行（区别于阶段全票确认）；
 *  - 多审批人语义：decide 逐个收集审批人投票（approvals 累积留痕），按 approvalRule 定案——
 *    any（缺省）= 任一裁决即定案（approve → approved / reject → rejected，向后兼容）、
 *    majority = 过半 approve 通过（不可翻盘时提前定案）、unanimous = 全票 approve 通过（任一 reject 立即驳回）；
 *  - 终态不可再裁决（状态机由仓储层 decide 保证，见 ApprovalTicketStateError）；
 *  - 整单即审计记录：requesterId（发起人）/ approverIds（RACI 的 A 角色）/ approvals（逐票投票）/ decision / decidedAt 留痕。
 */
export interface ApprovalTicket {
  id: string;
  requirementId: string;
  /** 高危操作（如 merge-artifact / publish-artifact / delete-artifact / change-dependency-source） */
  operation: string;
  risk: ApprovalTicketRisk;
  description: string;
  status: ApprovalTicketStatus;
  /** 发起人（需执行高危操作的工程师） */
  requesterId: string;
  /** 审批人（可多人；RACI 审批角色写入处） */
  approverIds: string[];
  /** 多审批人定案规则（#11；缺省 any = 任一裁决即定案，向后兼容） */
  approvalRule?: ApprovalRule;
  /** 各审批人的投票记录（#11；pending 中逐票累积，定案后保留全量留痕） */
  approvals?: ApprovalTicketVote[];
  /** 定案结果（status 为 approved/rejected 时有值；any = 首个裁决，majority/unanimous = 规则聚合） */
  decision?: 'approve' | 'reject';
  /** 裁决意见（拒绝时建议填原因；多审批人语义下为定案那一票的意见） */
  comment?: string;
  createdAt?: string;
  decidedAt?: string;
}

/** 审批裁决入参（POST /api/v1/approval-tickets/:id/decide 的 body） */
export interface ApprovalTicketDecision {
  approverId: string;
  decision: 'approve' | 'reject';
  comment?: string;
}

// ===========================================================================
// 缺口②：阶段文档（人上传/粘贴，文档驱动 SDLC）
// ===========================================================================

/** 阶段文档内容来源：paste=粘贴文本框 / file=上传文件（二选一）。 */
export type StageDocumentContentType = 'paste' | 'file';

/**
 * 阶段文档（缺口②：人上传/粘贴的阶段文档）。
 *
 * 语义（批次3：#4 多类型/多篇演进，向后兼容）：
 *  - 每阶段可配置多类文档类型 docType（对应 flow 模板阶段 docTypes[].key，如 schema-doc / spec-doc）；
 *  - 同类型下可有多篇（docKey 唯一，同篇多次上传/粘贴 = 篇内版本链 version 递增）；
 *  - 上传（file）docName 用原文件名；粘贴（paste）docName 用自定义标题（即原 title）；
 *  - 旧数据无 docType/docKey → 读侧回退 docType='default'、docKey=自身 id（单篇单版）；
 *  - 与 packages/contracts/src/generated/types.ts 的 StageDocument 同构（只消费，字段可选向后兼容）。
 *    org 是叶子包、不新增 @dlc 依赖（锁文件冻结），故本地定义同构类型，不 import contracts。
 */
export interface StageDocument {
  id: string;
  requirementId: string;
  stageId: string;
  title: string;
  content: string;
  contentType: StageDocumentContentType;
  uploadedBy: string;
  uploadedAt: string;
  /** 版本号（v1、v2…；服务端按 篇（stageId+docType+docKey）自动递增） */
  version?: string;
  /** 文档类型 key（对应 flow 模板阶段 docTypes[].key）；缺省 'default' */
  docType?: string;
  /** 篇标识：同一篇多次上传/粘贴共享；缺省 = 自身 id（单篇单版，旧数据兼容） */
  docKey?: string;
  /** 篇名：上传=原文件名 / 粘贴=自定义标题；缺省回退 title */
  docName?: string;
}

/** 换人目标：换负责人 or 换审批人 */
export type ReassignmentTarget = 'owner' | 'approver';

/** 换人审计（append-only；每次换人一条；不额外走审批） */
export interface ReassignmentAudit {
  id: string;
  requirementId: string;
  stageId: string;
  target: ReassignmentTarget;
  /** 操作人（发起换人者） */
  operatorId: string;
  /** 旧人 → 新人 */
  fromUserId: string;
  toUserId: string;
  reason: string;
  createdAt: string;
}

// ===========================================================================
// 身份与空间域（身份与权限体系设计 v1，阶段 1）
// ===========================================================================

/** 协作空间类型：实体组织 / 项目 / 虚拟组织。三类共用同一模型。 */
export type SpaceType = 'org' | 'project' | 'virtual';
/** 空间状态：归档空间保留只读，不删除。 */
export type SpaceStatus = 'active' | 'archived';

/**
 * 协作空间 —— 权限与业务数据的归属容器。
 *  - id 不可变，全系统以此引用；name 单份存储于此，改名只更新本表。
 *  - sourceRef 为外部组织 stable id（实体组织 space 用），唯一且可空。
 *  - 判定唯一性只依据 stable id，不依据名称。
 */
export interface Space {
  id: string;
  name: string;
  type: SpaceType;
  /** 空间负责人（user id） */
  ownerId?: string;
  /** 外部组织 stable id（实体组织同步用） */
  sourceRef?: string;
  status: SpaceStatus;
  createdAt?: string;
  updatedAt?: string;
}

/** 成员角色：owner / manager / member / approver。授权上限按此排序。 */
export type MembershipRole = 'owner' | 'manager' | 'member' | 'approver';
/** 成员来源：同步器只动 hr_sync，其余来源不随组织同步变动。 */
export type MembershipSource = 'hr_sync' | 'appointment' | 'committee';

/**
 * 成员关系 —— 主体与 space 的关联。
 *  - 同一人同一空间同一来源仅一条（同步幂等）。
 *  - expiresAt 用于限期抽调/临时授权，到期失效。
 */
export interface Membership {
  id: string;
  userId: string;
  spaceId: string;
  role: MembershipRole;
  source: MembershipSource;
  expiresAt?: string;
  createdAt?: string;
  updatedAt?: string;
}

/** 外部身份来源：标准协议（oidc）与企业 IM/HR 私有来源。 */
export type IdentityProvider = 'local' | 'dingtalk' | 'feishu' | 'wecom' | 'oidc' | 'hr';

/**
 * 外部身份绑定 —— 内部主体与外部 IdP 账号的映射。
 *  - (provider, externalId) 唯一，是同步幂等的锚点。
 *  - attributes 存来源同步的属性（部门/项目/角色等），JSON 结构。
 */
export interface IdentityLink {
  id: string;
  userId: string;
  provider: IdentityProvider;
  externalId: string;
  attributes?: Record<string, unknown>;
  createdAt?: string;
  updatedAt?: string;
}

/** 变更单状态：待确认 → 已确认/驳回 → 已执行。 */
export type ChangeRequestStatus = 'pending' | 'confirmed' | 'rejected' | 'applied';

/**
 * 组织同步变更单 —— 歧义变更的待确认记录。
 * 连接器后台生成；页面只做展示与归属确认，不参与判断逻辑。
 */
export interface ChangeRequest {
  id: string;
  kind: 'merge' | 'split' | 'ambiguous';
  provider: string;
  sourceRef?: string;
  disappearedSpaceIds: string[];
  memberMoves?: Array<{ memberRef: string; fromRef: string; toRef?: string }>;
  affectedData?: Array<{ type: string; id: string; spaceId: string; title?: string }>;
  status: ChangeRequestStatus;
  /** 人工确认结果：数据迁到哪个 space */
  resolution?: { targetSpaceId: string; operatorId: string; note?: string; decidedAt: string };
  createdAt: string;
  updatedAt?: string;
}
