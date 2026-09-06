/**
 * 校验历史 API 封装（缺口⑤：校验留痕 + 按需求查询 + diff 比对 + 下载导出）。
 * 对应 @dlc/api 的 /api/v1/validation-history/* 路由（validation-history-routes.ts）。
 * 前端本地类型，不 import 后端包（见 services/typings.d.ts 解耦约定）。
 */
import dlcRequest from '@/utils/request';

export type ValidationOutcome = 'pass' | 'block' | 'flag';

/** 一条校验记录（字段对齐 @dlc/orc-flow 的 ValidationRecord）。 */
export interface ValidationRecord {
  id: string;
  projectId: string;
  stageId: string;
  traceId: string;
  outcome: ValidationOutcome;
  /** 违规明细（pass = 空数组；block = 门禁/hook 违规）。 */
  violations: string[];
  decidedBy: string;
  timestamp: string;
  artifactVersion?: string;
}

/** GET /api/v1/validation-history?projectId=&stageId=：按需求查校验历史（新→旧，stageId 可选）。 */
export function listValidationHistory(query: {
  projectId: string;
  stageId?: string;
}): Promise<ValidationRecord[]> {
  const qs = new URLSearchParams({ projectId: query.projectId });
  if (query.stageId) qs.set('stageId', query.stageId);
  return dlcRequest<ValidationRecord[]>(`/api/v1/validation-history?${qs.toString()}`, {
    method: 'GET',
  });
}

export interface ValidationHistoryPage {
  items: ValidationRecord[];
  total: number;
  page: number;
  pageSize: number;
}

export function listValidationHistoryPage(
  page: number,
  pageSize: number,
  query: { projectId: string; stageId?: string },
): Promise<ValidationHistoryPage> {
  const qs = new URLSearchParams({
    projectId: query.projectId,
    page: String(page),
    pageSize: String(pageSize),
  });
  if (query.stageId) qs.set('stageId', query.stageId);
  return dlcRequest<ValidationHistoryPage>(`/api/v1/validation-history?${qs.toString()}`, {
    method: 'GET',
  });
}

/** GET /api/v1/validation-history/:id：单条校验记录。 */
export function getValidationHistory(id: string): Promise<ValidationRecord> {
  return dlcRequest<ValidationRecord>(
    `/api/v1/validation-history/${encodeURIComponent(id)}`,
    { method: 'GET' },
  );
}

/**
 * GET /api/v1/validation-history/export?projectId=&format=json|csv：下载导出。
 * 同源相对路径直接 fetch（/api/... 由 dev proxy / 生产 nginx 转发），
 * 以 blob 触发浏览器下载（后端 Content-Disposition attachment）。
 */
export async function exportValidationHistory(
  projectId: string,
  format: 'json' | 'csv' = 'json',
): Promise<void> {
  const res = await fetch(
    `/api/v1/validation-history/export?projectId=${encodeURIComponent(projectId)}&format=${format}`,
  );
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new Error(body?.error?.message ?? `导出失败（HTTP ${res.status}）`);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `validation-history-${projectId}.${format}`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}
