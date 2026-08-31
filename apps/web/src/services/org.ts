/**
 * 组织与需求管理 API 封装（对应 @dlc/api 的 org-routes）。
 * 直连 @dlc/api，无 BFF。
 */
import dlcRequest from '@/utils/request';

export interface User {
  id: string;
  name: string;
  authSource: 'local' | 'dingtalk';
  status: string;
  avatar?: string;
  dingtalkUnionId?: string;
}

export interface Team {
  id: string;
  code: string;
  name: string;
  description?: string;
  /** 上级团队 id（一级团队无/空；最多两级） */
  parentId?: string;
  /** 该团队挂载的 flow 模板引用（一级挂默认、二级可覆盖；空 = 继承上级/默认） */
  templateRefId?: string;
  templateRefVersion?: string;
}

/** 团队树节点（GET /api/v1/teams/tree：一级团队嵌套二级小团队）。 */
export interface TeamNode extends Team {
  children?: TeamNode[];
}

export interface TeamMember {
  id: string;
  teamId: string;
  userId: string;
  role: 'lead' | 'member';
  user?: User;
}

export interface StageAssignment {
  id: string;
  requirementId: string;
  stageId: string;
  ownerIds: string[];
  approverIds: string[];
  reviewRequired: boolean;
}

export interface Requirement {
  id: string;
  projectId: string;
  title: string;
  description?: string;
  teamId: string;
  ownerId: string;
  priority?: string;
  dueDate?: string;
  lifecycle: 'draft' | 'active' | 'done' | 'archived' | 'cancelled';
  currentStage?: string;
  templateRefId: string;
  templateRefVersion: string;
  stageAssignments?: StageAssignment[];
}

export interface StageAssignmentInput {
  stageId: string;
  ownerIds: string[];
  approverIds?: string[];
  reviewRequired?: boolean;
}

export interface CreateRequirementInput {
  title: string;
  description?: string;
  teamId: string;
  ownerId: string;
  priority?: string;
  dueDate?: string;
  templateId?: string;
  stageAssignments: StageAssignmentInput[];
}

// ===========================================================================
// 认证
// ===========================================================================

export function register(input: { username: string; password: string; name?: string }): Promise<User> {
  return dlcRequest<User>('/api/v1/auth/register', { method: 'POST', data: input });
}

export function login(input: { username: string; password: string }): Promise<User> {
  return dlcRequest<User>('/api/v1/auth/login', { method: 'POST', data: input });
}

// ===========================================================================
// 团队
// ===========================================================================

export function getTeams(): Promise<Team[]> {
  return dlcRequest<Team[]>('/api/v1/teams', { method: 'GET' });
}

/** 团队树形端点：一级团队嵌套二级小团队。 */
export function getTeamTree(): Promise<TeamNode[]> {
  return dlcRequest<TeamNode[]>('/api/v1/teams/tree', { method: 'GET' });
}

export function createTeam(input: {
  code: string;
  name: string;
  description?: string;
  /** 上级团队 id（空 = 一级团队） */
  parentId?: string;
  /** 挂载模板（org 模板 code，服务端映射为 flow id dlc/{code}） */
  templateCode?: string;
}): Promise<Team> {
  return dlcRequest<Team>('/api/v1/teams', { method: 'POST', data: input });
}

export function getTeamMembers(teamId: string): Promise<TeamMember[]> {
  return dlcRequest<TeamMember[]>(`/api/v1/teams/${encodeURIComponent(teamId)}/members`, {
    method: 'GET',
  });
}

export function addTeamMember(teamId: string, userId: string, role: 'lead' | 'member'): Promise<TeamMember> {
  return dlcRequest<TeamMember>(`/api/v1/teams/${encodeURIComponent(teamId)}/members`, {
    method: 'PUT',
    data: { userId, role },
  });
}

// ===========================================================================
// 用户（成员候选）
// ===========================================================================

export function getUsers(teamId?: string): Promise<User[]> {
  const qs = teamId ? `?teamId=${encodeURIComponent(teamId)}` : '';
  return dlcRequest<User[]>(`/api/v1/users${qs}`, { method: 'GET' });
}

// ===========================================================================
// 需求
// ===========================================================================

export function getRequirements(teamId?: string): Promise<Requirement[]> {
  const qs = teamId ? `?teamId=${encodeURIComponent(teamId)}` : '';
  return dlcRequest<Requirement[]>(`/api/v1/requirements${qs}`, { method: 'GET' });
}

export function createRequirement(input: CreateRequirementInput): Promise<Requirement> {
  return dlcRequest<Requirement>('/api/v1/requirements', { method: 'POST', data: input });
}

export function getRequirement(id: string): Promise<Requirement> {
  return dlcRequest<Requirement>(`/api/v1/requirements/${encodeURIComponent(id)}`, { method: 'GET' });
}

export function updateStageAssignments(
  id: string,
  stageAssignments: StageAssignmentInput[],
): Promise<StageAssignment[]> {
  return dlcRequest<StageAssignment[]>(
    `/api/v1/requirements/${encodeURIComponent(id)}/stage-assignments`,
    { method: 'PUT', data: { stageAssignments } },
  );
}

export function startRequirement(id: string): Promise<{ workflowId: string; alreadyRunning: boolean }> {
  return dlcRequest<{ workflowId: string; alreadyRunning: boolean }>(
    `/api/v1/requirements/${encodeURIComponent(id)}/start`,
    { method: 'POST' },
  );
}

// ===========================================================================
// 审批
// ===========================================================================

export type ApprovalDecision = 'approve' | 'reject' | 'request-changes';

export interface StageApprovalStatus {
  stageId: string;
  approvers: string[];
  approved: string[];
  rejected: { approverId: string; decision: ApprovalDecision; comment?: string }[];
  allApproved: boolean;
}

export interface RequirementTemplateStage {
  stageId: string;
  approvalRequired: boolean;
  reviewRequired: boolean;
}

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

export function getTemplates(): Promise<RequirementTemplate[]> {
  return dlcRequest<RequirementTemplate[]>('/api/v1/templates', { method: 'GET' });
}

/** POST /api/v1/templates 请求体：新建流程模板（阶段列表 + 审批/评审开关）。 */
export interface CreateTemplateInput {
  code: string;
  name: string;
  version?: string;
  stages: { stageId: string; approvalRequired?: boolean; reviewRequired?: boolean }[];
}

/** POST /api/v1/templates：新建模板（org 的 RequirementTemplate；flow 模板发布流转后端就绪后另行接入）。 */
export function createTemplate(input: CreateTemplateInput): Promise<RequirementTemplate> {
  return dlcRequest<RequirementTemplate>('/api/v1/templates', { method: 'POST', data: input });
}

/** POST /api/v1/auth/dingtalk/sync 响应：本次通讯录全量同步新建统计（幂等 upsert）。 */
export interface DingtalkSyncStats {
  syncedUsers: number;
  syncedTeams: number;
  syncedMembers: number;
}

/** POST /api/v1/auth/dingtalk/sync：钉钉通讯录全量同步（未配置 DINGTALK_* → 503）。 */
export function syncDingtalkUsers(): Promise<DingtalkSyncStats> {
  return dlcRequest<DingtalkSyncStats>('/api/v1/auth/dingtalk/sync', { method: 'POST' });
}

export interface ApprovalResult {
  stageId: string;
  decision: ApprovalDecision;
  allApproved?: boolean;
  advanced?: boolean;
  pending?: string[];
}

export function getApprovals(id: string): Promise<StageApprovalStatus[]> {
  return dlcRequest<StageApprovalStatus[]>(`/api/v1/requirements/${encodeURIComponent(id)}/approvals`, {
    method: 'GET',
  });
}

export function submitApproval(
  id: string,
  stageId: string,
  input: { approverId: string; decision: ApprovalDecision; comment?: string },
): Promise<ApprovalResult> {
  return dlcRequest<ApprovalResult>(
    `/api/v1/requirements/${encodeURIComponent(id)}/stages/${encodeURIComponent(stageId)}/approvals`,
    { method: 'POST', data: input },
  );
}
