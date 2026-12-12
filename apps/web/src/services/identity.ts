/**
 * 身份与权限管理 API 封装（对应 @dlc/api 的 authorize-routes）。
 * 直连 @dlc/api，无 BFF。
 */
import dlcRequest from '@/utils/request';
import type { User } from './org';

export type { User };

export interface Space {
  id: string;
  name: string;
  type: 'org' | 'project' | 'virtual';
  ownerId?: string;
  sourceRef?: string;
  status: 'active' | 'archived';
  createdAt?: string;
  updatedAt?: string;
}

export interface Membership {
  id: string;
  userId: string;
  spaceId: string;
  role: 'owner' | 'manager' | 'member' | 'approver';
  source: 'hr_sync' | 'appointment' | 'committee';
  expiresAt?: string;
  createdAt?: string;
}

export interface Policy {
  id: string;
  name: string;
  version?: string;
  effect: 'allow' | 'deny';
  actions: string[];
  resourceType: string;
  match: { type: 'attribute' | 'exact'; expression: string | string[] };
  condition?: { left: string; op: string; right: unknown };
  priority?: number;
  effectiveFrom?: string;
  effectiveTo?: string;
  enabled: boolean;
}

export interface Grant {
  id: string;
  resourceId: string;
  subjectId: string;
  effect: 'allow' | 'deny';
  expiresAt?: string;
}

export interface ChangeRequest {
  id: string;
  kind: 'merge' | 'split' | 'ambiguous';
  provider: string;
  sourceRef?: string;
  disappearedSpaceIds: string[];
  memberMoves?: Array<{ memberRef: string; fromRef: string; toRef?: string }>;
  affectedData?: Array<{ type: string; id: string; spaceId: string; title?: string }>;
  status: 'pending' | 'confirmed' | 'rejected' | 'applied';
  resolution?: { targetSpaceId: string; operatorId: string; note?: string; decidedAt: string };
  createdAt: string;
}

// ===== Space =====

export async function getSpaces(params?: { type?: string; status?: string }): Promise<Space[]> {
  const query = params === undefined ? '' : `?${new URLSearchParams(params).toString()}`;
  return dlcRequest<Space[]>(`/api/v1/spaces${query}`, { method: 'GET' });
}

export async function createSpace(data: {
  name: string; type: Space['type']; ownerId?: string; sourceRef?: string;
}): Promise<Space> {
  return dlcRequest<Space>('/api/v1/spaces', { method: 'POST', data });
}

export async function updateSpace(id: string, data: { name?: string; ownerId?: string }): Promise<Space> {
  return dlcRequest<Space>(`/api/v1/spaces/${encodeURIComponent(id)}`, { method: 'PATCH', data });
}

export async function archiveSpace(id: string): Promise<Space> {
  return dlcRequest<Space>(`/api/v1/spaces/${encodeURIComponent(id)}/archive`, { method: 'POST' });
}

// ===== Membership =====

export async function getMemberships(params?: { spaceId?: string; userId?: string }): Promise<Membership[]> {
  const query = params === undefined ? '' : `?${new URLSearchParams(params).toString()}`;
  return dlcRequest<Membership[]>(`/api/v1/memberships${query}`, { method: 'GET' });
}

export async function addMembership(data: {
  userId: string; spaceId: string; role: Membership['role'];
  source?: Membership['source']; expiresAt?: string;
}): Promise<Membership> {
  return dlcRequest<Membership>('/api/v1/memberships', { method: 'POST', data });
}

export async function removeMembership(id: string): Promise<void> {
  await dlcRequest(`/api/v1/memberships/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// ===== Policy =====

export async function getPolicies(): Promise<Policy[]> {
  return dlcRequest<Policy[]>('/api/v1/policies', { method: 'GET' });
}

export async function createPolicy(data: Partial<Policy>): Promise<Policy> {
  return dlcRequest<Policy>('/api/v1/policies', { method: 'POST', data });
}

export async function deletePolicy(id: string): Promise<void> {
  await dlcRequest(`/api/v1/policies/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// ===== Grant =====

export async function getGrants(subjectId: string): Promise<Grant[]> {
  return dlcRequest<Grant[]>(`/api/v1/grants?subjectId=${encodeURIComponent(subjectId)}`, { method: 'GET' });
}

export async function setGrant(data: {
  resourceId: string; subjectId: string; effect: Grant['effect']; expiresAt?: string;
}): Promise<Grant> {
  return dlcRequest<Grant>('/api/v1/grants', { method: 'POST', data });
}

// ===== ChangeRequest =====

export async function getChangeRequests(status?: string): Promise<ChangeRequest[]> {
  const query = status === undefined ? '' : `?status=${encodeURIComponent(status)}`;
  return dlcRequest<ChangeRequest[]>(`/api/v1/change-requests${query}`, { method: 'GET' });
}

export async function confirmChangeRequest(
  id: string, data: { targetSpaceId: string; note?: string },
): Promise<ChangeRequest> {
  return dlcRequest<ChangeRequest>(`/api/v1/change-requests/${encodeURIComponent(id)}/confirm`, {
    method: 'POST', data,
  });
}

export async function rejectChangeRequest(id: string): Promise<void> {
  await dlcRequest(`/api/v1/change-requests/${encodeURIComponent(id)}/reject`, { method: 'POST' });
}
