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
