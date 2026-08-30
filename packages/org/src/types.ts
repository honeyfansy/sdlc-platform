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
  /** 本地账号登录名（唯一；钉钉账号为空） */
  username?: string;
  /** 本地账号密码哈希（scrypt salt:hash；钉钉账号为空） */
  passwordHash?: string;
  /** 钉钉 unionId（跨应用唯一；本地账号为空） */
  dingtalkUnionId?: string;
  /** 钉钉企业内 userId（本地账号为空） */
  dingtalkUserId?: string;
  name: string;
  avatar?: string;
  authSource: AuthSource;
  status: UserStatus;
  createdAt?: string;
  updatedAt?: string;
}

/** 团队（机票团队 / 酒店团队…） */
export interface Team {
  id: string;
  /** 团队编码（如 flight / hotel，唯一） */
  code: string;
  name: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
}

/** 团队成员（多对多；role 区分团队负责人 / 普通成员；借调 = 加一条记录） */
export interface TeamMember {
  id: string;
  teamId: string;
  userId: string;
  role: TeamRole;
  createdAt?: string;
}

/** 需求（= 项目） */
export interface Requirement {
  id: string;
  /** 需求 ID / 项目 ID（flowEngine projectId，唯一） */
  projectId: string;
  title: string;
  description?: string;
  teamId: string;
  /** 需求负责人（全生命周期 1 人） */
  ownerId: string;
  /** 优先级（高/中/低，自由文本） */
  priority?: string;
  /** 期望日期 YYYY-MM-DD */
  dueDate?: string;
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
