/**
 * 组织与需求管理 API 封装（对应 @dlc/api 的 org-routes）。
 * 直连 @dlc/api，无 BFF。
 */
import dlcRequest from '@/utils/request';

export interface User {
  id: string;
  name: string;
  /** 登录用户名（本地注册用户名；钉钉同步用户通常为空，若有则与本地可能同名） */
  username?: string;
  authSource: 'local' | 'dingtalk';
  status: string;
  avatar?: string;
  dingtalkUnionId?: string;
  /** 全局管理员标记（requireGlobalAdmin 依据） */
  isGlobalAdmin?: boolean;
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
  /** 子管理员（团队内可代行 lead 部分权限） */
  subAdmin?: boolean;
  /** 职能角色（业务域角色标识） */
  functionalRole?: string;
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
  /** 团队数据源已改为全部自维护；需求可不归属团队（可选）。 */
  teamId?: string;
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
  /** 可选：不传则需求不归属团队。 */
  teamId?: string;
  ownerId: string;
  priority?: string;
  dueDate?: string;
  templateId?: string;
  stageAssignments: StageAssignmentInput[];
}

// ===========================================================================
// 认证
// ===========================================================================

/** 登录/注册成功返回：用户 + 会话 token（Task 5 起与后端一致）。 */
export interface LoginResult {
  user: User;
  token: string;
}

export function register(input: { username: string; password: string; name?: string }): Promise<LoginResult> {
  return dlcRequest<LoginResult>('/api/v1/auth/register', { method: 'POST', data: input });
}

export function login(input: { username: string; password: string }): Promise<LoginResult> {
  return dlcRequest<LoginResult>('/api/v1/auth/login', { method: 'POST', data: input });
}

/** GET /api/v1/auth/me：按 token 取当前登录用户。 */
export function getMe(): Promise<User> {
  return dlcRequest<User>('/api/v1/auth/me', { method: 'GET' });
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

export function removeTeamMember(teamId: string, userId: string): Promise<{ ok: boolean }> {
  return dlcRequest<{ ok: boolean }>(
    `/api/v1/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`,
    { method: 'DELETE' },
  );
}

/** PUT /api/v1/teams/:id/members 部分更新：委派/回收子管理员（仅 lead/全局管理员，后端 403 兜底）。 */
export function setMemberSubAdmin(teamId: string, userId: string, subAdmin: boolean): Promise<TeamMember> {
  return dlcRequest<TeamMember>(`/api/v1/teams/${encodeURIComponent(teamId)}/members`, {
    method: 'PUT',
    data: { userId, subAdmin },
  });
}

/** PUT /api/v1/teams/:id/members 部分更新：设置/清空职能角色（空串 = 清空，后端 undefined 语义）。 */
export function updateMemberFunctionalRole(
  teamId: string,
  userId: string,
  functionalRole: string,
): Promise<TeamMember> {
  return dlcRequest<TeamMember>(`/api/v1/teams/${encodeURIComponent(teamId)}/members`, {
    method: 'PUT',
    data: { userId, functionalRole },
  });
}

/** PATCH /api/v1/users/:id：禁用/恢复用户（仅全局管理员，后端 requireGlobalAdmin 403 兜底）。 */
export function setUserStatus(userId: string, status: 'active' | 'disabled'): Promise<User> {
  return dlcRequest<User>(`/api/v1/users/${encodeURIComponent(userId)}`, {
    method: 'PATCH',
    data: { status },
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

export interface RequirementPage {
  items: Requirement[];
  total: number;
  page: number;
  pageSize: number;
}

/** 需求列表服务端分页查询（主列表用；getRequirements 仍用于需要全量的小上下文）。 */
export function getRequirementsPage(
  page: number,
  pageSize: number,
  teamId?: string,
): Promise<RequirementPage> {
  const qs = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
  if (teamId) qs.set('teamId', teamId);
  return dlcRequest<RequirementPage>(`/api/v1/requirements?${qs.toString()}`, { method: 'GET' });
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

/** POST .../stage-assignments/reassign 请求体：单点换人（一次只换一个人）。 */
export interface ReassignStageAssignmentInput {
  stageId: string;
  target: 'owner' | 'approver';
  /** 当前名单里要被换掉的单个人 */
  fromUserId: string;
  /** 单个接替者 */
  toUserId: string;
  reason: string;
}

/** 换人审计记录（对齐 @dlc/org ReassignmentAudit；append-only）。 */
export interface ReassignmentAudit {
  id: string;
  requirementId: string;
  stageId: string;
  target: 'owner' | 'approver';
  operatorId: string;
  fromUserId: string;
  toUserId: string;
  reason: string;
  createdAt: string;
}

/** 单点换人（需求启动后换负责人/审批人；403 无权 / 409 终态或旧人不在名单 / 422 接替者非团队成员）。 */
export function reassignRequirement(
  id: string,
  input: ReassignStageAssignmentInput,
): Promise<{ assignment: StageAssignment; reassignment: ReassignmentAudit }> {
  return dlcRequest<{ assignment: StageAssignment; reassignment: ReassignmentAudit }>(
    `/api/v1/requirements/${encodeURIComponent(id)}/stage-assignments/reassign`,
    { method: 'POST', data: input },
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

/** GET /api/v1/templates：默认只返回启用；includeDisabled=true 返回全部（含软删除，配置台用）。 */
export function getTemplates(includeDisabled?: boolean): Promise<RequirementTemplate[]> {
  const qs = includeDisabled ? '?includeDisabled=true' : '';
  return dlcRequest<RequirementTemplate[]>(`/api/v1/templates${qs}`, { method: 'GET' });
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

/** PUT /api/v1/templates/:id 请求体：字段缺省保留原值（本任务用 enabled 切换启用/停用）。 */
export interface UpdateTemplateInput {
  enabled?: boolean;
  name?: string;
  code?: string;
  version?: string;
  stages?: { stageId: string; approvalRequired?: boolean; reviewRequired?: boolean }[];
}

/** PUT /api/v1/templates/:id：更新模板（全量字段覆盖、缺省保留原值；enabled 用于启用/停用）。 */
export function updateTemplate(id: string, input: UpdateTemplateInput): Promise<RequirementTemplate> {
  return dlcRequest<RequirementTemplate>(`/api/v1/templates/${encodeURIComponent(id)}`, {
    method: 'PUT',
    data: input,
  });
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

// ===========================================================================
// flow 流程模板（FlowTemplate：真正驱动流程引擎的模板，GET/POST/PUT/DELETE/publish）
// ===========================================================================

export type FlowTemplateScope = 'global' | 'team' | 'project';
export type FlowTemplateStatus = 'draft' | 'in-review' | 'active' | 'superseded';

/** FlowTemplate 阶段文档类型（对齐 @dlc/contracts StageDocType；模板级每阶段可配多类，供上传页下拉）。 */
export interface FlowStageDocType {
  /** 类型唯一标识（如 schema-doc / spec-doc；同版本阶段内唯一） */
  key: string;
  /** 类型显示名（如 schema 文档 / 内容 Spec 文档） */
  name: string;
  /** 该阶段是否必须至少一篇此类型 */
  required?: boolean;
  /** 面向：ai=给 AI / human=给人 / both */
  audience?: 'ai' | 'human' | 'both';
}

/** FlowTemplate 阶段节点（对齐 @dlc/contracts StageNode；前端不 import 后端包，见 typings.d.ts 约定）。 */
export interface FlowTemplateNode {
  stageId: string;
  libraryRef: string;
  dependsOn: { nodeId: string; waitFor: 'all' | 'any'; optional?: boolean; artifactTypes?: string[] }[];
  optional?: boolean;
  mode?: 'ai' | 'manual' | 'skip';
  /** 该阶段需上传/粘贴的文档类型（可空；上传页按此渲染下拉 + 校验必填） */
  docTypes?: FlowStageDocType[];
}

/** FlowTemplate（对齐 @dlc/contracts FlowTemplate；状态只经 publish 流转）。 */
export interface FlowTemplate {
  id: string;
  version: string;
  name: string;
  scope: FlowTemplateScope;
  nodes: FlowTemplateNode[];
  status: FlowTemplateStatus;
  changelog?: string;
  createdAt?: string;
  updatedAt?: string;
}

/** GET /api/v1/flow-templates：列表（?id= 过滤；版本 新→旧）。 */
export function getFlowTemplates(id?: string): Promise<FlowTemplate[]> {
  const qs = id ? `?id=${encodeURIComponent(id)}` : '';
  return dlcRequest<FlowTemplate[]>(`/api/v1/flow-templates${qs}`, { method: 'GET' });
}

/** POST /api/v1/flow-templates 请求体：保存 draft（status 由服务端强制 draft）。 */
export interface CreateFlowTemplateInput {
  /** 缺省服务端生成 flow/{uuid}；如 team/qa、dlc/flight */
  id?: string;
  /** 缺省 v1.0.0 */
  version?: string;
  name: string;
  scope?: FlowTemplateScope;
  nodes: FlowTemplateNode[];
  changelog?: string;
}

/** POST /api/v1/flow-templates：保存 draft（新建版本）。 */
export function createFlowTemplate(input: CreateFlowTemplateInput): Promise<FlowTemplate> {
  return dlcRequest<FlowTemplate>('/api/v1/flow-templates', { method: 'POST', data: input });
}

/** PUT /api/v1/flow-templates/:id 请求体：version 必填定位版本行；名称/范围/节点/changelog 覆盖。 */
export interface UpdateFlowTemplateInput {
  version: string;
  name?: string;
  scope?: FlowTemplateScope;
  nodes?: FlowTemplateNode[];
  changelog?: string;
}

/** PUT /api/v1/flow-templates/:id：更新指定版本（状态不变，发布走 publish）。 */
export function updateFlowTemplate(id: string, input: UpdateFlowTemplateInput): Promise<FlowTemplate> {
  return dlcRequest<FlowTemplate>(`/api/v1/flow-templates/${encodeURIComponent(id)}`, {
    method: 'PUT',
    data: input,
  });
}

/** DELETE /api/v1/flow-templates/:id：?version= 删指定版本；缺省删该 id 全部版本。 */
export function deleteFlowTemplate(id: string, version?: string): Promise<{ ok: boolean; deleted: number }> {
  const qs = version ? `?version=${encodeURIComponent(version)}` : '';
  return dlcRequest<{ ok: boolean; deleted: number }>(
    `/api/v1/flow-templates/${encodeURIComponent(id)}${qs}`,
    { method: 'DELETE' },
  );
}

/** POST /api/v1/flow-templates/:id/publish 响应：draft→in-review→active 推进一档。 */
export interface PublishFlowTemplateResult {
  ok: boolean;
  id: string;
  version: string;
  status: FlowTemplateStatus;
}

/** POST /api/v1/flow-templates/:id/publish：发布流转（draft→in-review→active，旧 active→superseded）。 */
export function publishFlowTemplate(id: string, version: string): Promise<PublishFlowTemplateResult> {
  return dlcRequest<PublishFlowTemplateResult>(
    `/api/v1/flow-templates/${encodeURIComponent(id)}/publish`,
    { method: 'POST', data: { version } },
  );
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
