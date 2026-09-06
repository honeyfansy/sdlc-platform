/**
 * Agent Profile 配置 API（对应 @dlc/api 的 agent-profile-routes）。
 */
import dlcRequest from '@/utils/request';

export interface AgentProfileDef {
  profileId: string;
  agentId: string;
  modelId: string;
}

export interface AgentProfileDefaults {
  globalDefaultProfileId: string;
  teamDefaults: Record<string, string>;
  requirementStage: Record<string, string>;
}

export interface AgentProfileResolution {
  profileId: string;
  agentId: string;
  modelId: string;
}

export function listAgentProfiles(): Promise<AgentProfileDef[]> {
  return dlcRequest<AgentProfileDef[]>('/api/v1/agent-profiles', { method: 'GET' });
}

export function upsertAgentProfile(profile: AgentProfileDef): Promise<{ ok: boolean }> {
  return dlcRequest('/api/v1/agent-profiles', { method: 'POST', data: profile });
}

export function getAgentProfileDefaults(): Promise<AgentProfileDefaults> {
  return dlcRequest<AgentProfileDefaults>('/api/v1/agent-profile/defaults', { method: 'GET' });
}

export function setGlobalDefault(profileId: string): Promise<{ ok: boolean }> {
  return dlcRequest('/api/v1/agent-profile/defaults/global', {
    method: 'PUT',
    data: { profileId },
  });
}

export function setTeamDefault(teamId: string, profileId: string): Promise<{ ok: boolean }> {
  return dlcRequest(
    `/api/v1/agent-profile/defaults/team/${encodeURIComponent(teamId)}`,
    { method: 'PUT', data: { profileId } },
  );
}

export function setRequirementStage(
  projectId: string,
  stageId: string,
  profileId: string,
): Promise<{ ok: boolean }> {
  return dlcRequest(
    `/api/v1/agent-profile/requirement-stage/${encodeURIComponent(projectId)}/${encodeURIComponent(stageId)}`,
    { method: 'PUT', data: { profileId } },
  );
}

export function resolveAgentProfile(
  projectId: string,
  stageId: string,
): Promise<AgentProfileResolution | null> {
  return dlcRequest<AgentProfileResolution | null>(
    `/api/v1/agent-profile/resolve?projectId=${encodeURIComponent(projectId)}&stageId=${encodeURIComponent(stageId)}`,
    { method: 'GET' },
  );
}
