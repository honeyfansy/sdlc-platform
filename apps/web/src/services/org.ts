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

export function createTeam(input: { code: string; name: string; description?: string }): Promise<Team> {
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
}

export function getTemplates(): Promise<RequirementTemplate[]> {
  return dlcRequest<RequirementTemplate[]>('/api/v1/templates', { method: 'GET' });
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
