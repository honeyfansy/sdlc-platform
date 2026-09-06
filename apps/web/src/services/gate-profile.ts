/**
 * 门禁配置单元（GateProfile）+ 模板阶段绑定 API 封装。
 *
 * 对应 @dlc/api 的 /api/v1/gate-profiles、/api/v1/gate-profile-bindings、/api/v1/gate-meta 路由。
 * 字段对齐 packages/orc-config/src/gate-profile.ts（前端本地类型，不 import 后端包）。
 */
import dlcRequest from '@/utils/request';

/** GateConfig（L1/L2/L3） */
export interface GateConfig {
  l1?: { schema?: string };
  l2?: { rules?: string[] };
  l3?: { evaluatorRef: string; mode: 'shadow' | 'block' };
}

/** 门禁配置单元（可复用） */
export interface GateProfile {
  id: string;
  version: string;
  name: string;
  scope: 'platform' | 'org';
  description?: string;
  gates: GateConfig;
}

/** 模板阶段 → 配置单元绑定 */
export interface GateProfileBinding {
  templateId: string;
  templateVersion: string;
  stageId: string;
  profileId: string;
  profileVersion?: string;
}

export interface GateMeta {
  l1Schemas: string[];
  l2Rules: string[];
  l3EvaluatorRefs: string[];
}

export function getGateMeta(): Promise<GateMeta> {
  return dlcRequest<GateMeta>('/api/v1/gate-meta', { method: 'GET' });
}

export function listGateProfiles(id?: string): Promise<GateProfile[]> {
  const qs = id ? `?id=${encodeURIComponent(id)}` : '';
  return dlcRequest<GateProfile[]>(`/api/v1/gate-profiles${qs}`, { method: 'GET' });
}

export interface SaveGateProfileInput {
  id: string;
  version: string;
  name: string;
  scope?: 'platform' | 'org';
  description?: string;
  gates: GateConfig;
}

export function createGateProfile(input: SaveGateProfileInput): Promise<GateProfile> {
  return dlcRequest<GateProfile>('/api/v1/gate-profiles', { method: 'POST', data: input });
}

export function updateGateProfile(id: string, input: SaveGateProfileInput): Promise<GateProfile> {
  return dlcRequest<GateProfile>(`/api/v1/gate-profiles/${encodeURIComponent(id)}`, {
    method: 'PUT',
    data: input,
  });
}

export function deleteGateProfile(id: string, version?: string): Promise<{ ok: boolean; deleted: number }> {
  const qs = version ? `?version=${encodeURIComponent(version)}` : '';
  return dlcRequest<{ ok: boolean; deleted: number }>(
    `/api/v1/gate-profiles/${encodeURIComponent(id)}${qs}`,
    { method: 'DELETE' },
  );
}

export function listGateProfileBindings(
  templateId: string,
  templateVersion: string,
): Promise<GateProfileBinding[]> {
  return dlcRequest<GateProfileBinding[]>(
    `/api/v1/gate-profile-bindings?templateId=${encodeURIComponent(templateId)}&templateVersion=${encodeURIComponent(templateVersion)}`,
    { method: 'GET' },
  );
}

export function saveGateProfileBinding(
  templateId: string,
  templateVersion: string,
  stageId: string,
  body: { profileId: string; profileVersion?: string },
): Promise<GateProfileBinding> {
  return dlcRequest<GateProfileBinding>(
    `/api/v1/gate-profile-bindings/${encodeURIComponent(templateId)}/${encodeURIComponent(templateVersion)}/${encodeURIComponent(stageId)}`,
    { method: 'PUT', data: body },
  );
}

export function deleteGateProfileBinding(
  templateId: string,
  templateVersion: string,
  stageId: string,
): Promise<{ ok: boolean }> {
  return dlcRequest<{ ok: boolean }>(
    `/api/v1/gate-profile-bindings/${encodeURIComponent(templateId)}/${encodeURIComponent(templateVersion)}/${encodeURIComponent(stageId)}`,
    { method: 'DELETE' },
  );
}
