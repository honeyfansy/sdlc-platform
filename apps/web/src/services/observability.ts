/**
 * 观测 / 日志排查 API 封装（对应 @dlc/api 的 observability 路由）。
 */
import dlcRequest from '@/utils/request';

export interface ObservabilityDiagnostics {
  totalEvents: number;
  validationIssues: { traceId: string; spanId: string; message: string }[];
  persistenceFailures: { traceId: string; spanId: string; message: string }[];
  exporterResults: unknown[];
}

export interface AuditRecord {
  projectId?: string;
  stageId?: string;
  action?: string;
  actor?: string;
  decision?: string;
  reason?: string;
  timestamp?: string;
  requestId?: string;
  [k: string]: unknown;
}

export interface DiagnosticsResponse {
  diagnostics: ObservabilityDiagnostics;
  recentAudit: AuditRecord[];
}

export function getDiagnostics(): Promise<DiagnosticsResponse> {
  return dlcRequest<DiagnosticsResponse>('/api/v1/observability/diagnostics', { method: 'GET' });
}

export interface AuditPage {
  items: AuditRecord[];
  total: number;
  page: number;
  pageSize: number;
}

/** 审计记录分页查询（最近在前）。 */
export function getAudit(page: number, pageSize: number): Promise<AuditPage> {
  return dlcRequest<AuditPage>(
    `/api/v1/audit?page=${page}&pageSize=${pageSize}`,
    { method: 'GET' },
  );
}
