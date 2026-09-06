/**
 * 高危操作审批单 API 封装（G-15，WBS 7.2/5.6：待批队列 + 异步审批 + 审计记录）。
 * 对应 @dlc/api 的 /api/v1/approval-tickets/* 路由（approval-routes.ts）。
 * 前端本地类型，不 import 后端包（见 services/typings.d.ts 解耦约定）。
 */
import dlcRequest from '@/utils/request';

export type ApprovalTicketRisk = 'high' | 'critical';
export type ApprovalTicketStatus = 'pending' | 'approved' | 'rejected';

/** 高危操作审批单（字段对齐 packages/org/src/types.ts ApprovalTicket）。 */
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
  /** 审批人（RACI 的 A 角色；可多人） */
  approverIds: string[];
  /** 裁决结果（终态时有值） */
  decision?: 'approve' | 'reject';
  comment?: string;
  createdAt?: string;
  decidedAt?: string;
}

export interface ApprovalTicketListQuery {
  /** 待批队列 = { status: 'pending' } */
  status?: ApprovalTicketStatus;
  requirementId?: string;
  /** 待我审批：approverIds 包含该审批人 */
  approverId?: string;
}

export interface CreateApprovalTicketInput {
  requirementId: string;
  operation: string;
  risk: ApprovalTicketRisk;
  description: string;
  requesterId: string;
  approverIds: string[];
}

/** GET /api/v1/approval-tickets：待批队列 / 列表（?status & ?requirementId & ?approverId）。 */
export function listApprovalTickets(query?: ApprovalTicketListQuery): Promise<ApprovalTicket[]> {
  const qs = new URLSearchParams();
  if (query?.status) qs.set('status', query.status);
  if (query?.requirementId) qs.set('requirementId', query.requirementId);
  if (query?.approverId) qs.set('approverId', query.approverId);
  const str = qs.toString();
  return dlcRequest<ApprovalTicket[]>(
    `/api/v1/approval-tickets${str ? `?${str}` : ''}`,
    { method: 'GET' },
  );
}

export interface ApprovalTicketPage {
  items: ApprovalTicket[];
  total: number;
  page: number;
  pageSize: number;
}

/** 审批单服务端分页查询。 */
export function listApprovalTicketsPage(
  page: number,
  pageSize: number,
  query?: ApprovalTicketListQuery,
): Promise<ApprovalTicketPage> {
  const qs = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
  if (query?.status) qs.set('status', query.status);
  if (query?.requirementId) qs.set('requirementId', query.requirementId);
  if (query?.approverId) qs.set('approverId', query.approverId);
  return dlcRequest<ApprovalTicketPage>(`/api/v1/approval-tickets?${qs.toString()}`, {
    method: 'GET',
  });
}

/** POST /api/v1/approval-tickets：创建审批单（进入待批队列）。 */
export function createApprovalTicket(input: CreateApprovalTicketInput): Promise<ApprovalTicket> {
  return dlcRequest<ApprovalTicket>('/api/v1/approval-tickets', { method: 'POST', data: input });
}

/** GET /api/v1/approval-tickets/:id：审批单详情（审计记录查询）。 */
export function getApprovalTicket(id: string): Promise<ApprovalTicket> {
  return dlcRequest<ApprovalTicket>(
    `/api/v1/approval-tickets/${encodeURIComponent(id)}`,
    { method: 'GET' },
  );
}

/** POST /api/v1/approval-tickets/:id/decide：异步审批裁决（仅 pending；approve/reject + comment）。 */
export function decideApprovalTicket(
  id: string,
  input: { approverId: string; decision: 'approve' | 'reject'; comment?: string },
): Promise<ApprovalTicket> {
  return dlcRequest<ApprovalTicket>(
    `/api/v1/approval-tickets/${encodeURIComponent(id)}/decide`,
    { method: 'POST', data: input },
  );
}
