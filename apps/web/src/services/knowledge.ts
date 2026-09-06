/**
 * 知识库 API 封装（对应 @dlc/api 的 /api/v1/knowledge/* 路由，G-01 知识库 + G-21 知识导入 / WBS 3.3、5.1.1）。
 *
 * 字段对齐 packages/knowledge-base/src/index.ts，但前端本地类型、不 import 后端包
 * （见 services/typings.d.ts 解耦约定）。
 */
import dlcRequest from '@/utils/request';

/** 知识条目（整合内容 = 唯一检索入口）。 */
export interface KnowledgeEntry {
  id: string;
  title: string;
  content: string;
  /** 知识类型（guideline / pattern / decision / glossary…）。 */
  type: string;
  /** 知识空间（flight / hotel / dlc-common…）。 */
  space: string;
  tags: string[];
  /** 来源引用（产物 artifactId / 外部 URL / 文件名）。 */
  sourceRef: string;
  /** 置信度 0~1。 */
  confidence: number;
  /** 自动标注：作用域（team / project / org）。 */
  scope?: string;
  /** 自动标注：过期时间 ISO。 */
  expiresAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** AI 写回三语义（add 新增 / update 覆盖 / merge 合并；永不物理删除）。 */
export interface KnowledgeWriteBack {
  /** update 目标条目 id（必填）；merge 可选（按 title+space 定位）。 */
  entryId?: string;
  action: 'add' | 'update' | 'merge';
  title: string;
  content: string;
  space: string;
  sourceRef: string;
  type?: string;
  tags?: string[];
  confidence?: number;
  scope?: string;
  expiresAt?: string;
}

/** G-21 导入清单项（原始记录，只读）。 */
export interface KnowledgeImportItem {
  id: string;
  title: string;
  content: string;
  space: string;
  source: string;
  confidence: number;
  type?: string;
  tags?: string[];
  importedAt?: string;
  status?: 'pending' | 'approved' | 'rejected';
}

/** GET /api/v1/knowledge：知识条目列表（支持 ?space= ?type= 过滤）。 */
export function listKnowledge(params?: { space?: string; type?: string }): Promise<KnowledgeEntry[]> {
  const qs: string[] = [];
  if (params?.space) qs.push(`space=${encodeURIComponent(params.space)}`);
  if (params?.type) qs.push(`type=${encodeURIComponent(params.type)}`);
  const suffix = qs.length > 0 ? `?${qs.join('&')}` : '';
  return dlcRequest<KnowledgeEntry[]>(`/api/v1/knowledge${suffix}`, { method: 'GET' });
}

export interface KnowledgePage {
  items: KnowledgeEntry[];
  total: number;
  page: number;
  pageSize: number;
}

/** 知识条目服务端分页查询。 */
export function listKnowledgePage(
  page: number,
  pageSize: number,
  params?: { space?: string; type?: string },
): Promise<KnowledgePage> {
  const qs = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
  if (params?.space) qs.set('space', params.space);
  if (params?.type) qs.set('type', params.type);
  return dlcRequest<KnowledgePage>(`/api/v1/knowledge?${qs.toString()}`, { method: 'GET' });
}

/** GET /api/v1/knowledge/search?q=：关键词检索（MVP 命中 title/content/tags）。 */
export function searchKnowledge(q: string): Promise<KnowledgeEntry[]> {
  return dlcRequest<KnowledgeEntry[]>(`/api/v1/knowledge/search?q=${encodeURIComponent(q)}`, {
    method: 'GET',
  });
}

/** POST /api/v1/knowledge：保存整合内容条目（UPSERT）。 */
export function createKnowledge(input: KnowledgeEntry): Promise<KnowledgeEntry> {
  return dlcRequest<KnowledgeEntry>('/api/v1/knowledge', { method: 'POST', data: input });
}

/** POST /api/v1/knowledge/write-back：AI 写回（add / update / merge 三语义）。 */
export function writeBackKnowledge(input: KnowledgeWriteBack): Promise<KnowledgeEntry> {
  return dlcRequest<KnowledgeEntry>('/api/v1/knowledge/write-back', { method: 'POST', data: input });
}

/** GET /api/v1/knowledge/import-queue：导入队列（原始记录，只读）。 */
export function getImportQueue(): Promise<KnowledgeImportItem[]> {
  return dlcRequest<KnowledgeImportItem[]>('/api/v1/knowledge/import-queue', { method: 'GET' });
}

/** POST /api/v1/knowledge/import：提交导入清单（返回入队 id 列表）。 */
export function submitKnowledgeImport(items: KnowledgeImportItem[]): Promise<string[]> {
  return dlcRequest<string[]>('/api/v1/knowledge/import', { method: 'POST', data: { items } });
}

/** POST /api/v1/knowledge/import/approve：人工 Gate 批准入库（返回入库条目）。 */
export function approveKnowledgeImport(ids: string[]): Promise<KnowledgeEntry[]> {
  return dlcRequest<KnowledgeEntry[]>('/api/v1/knowledge/import/approve', {
    method: 'POST',
    data: { ids },
  });
}

/** GET /api/v1/knowledge/import/sample-audit：10% 抽检清单（按 id 哈希确定性取样）。 */
export function sampleAuditKnowledge(): Promise<KnowledgeImportItem[]> {
  return dlcRequest<KnowledgeImportItem[]>('/api/v1/knowledge/import/sample-audit', {
    method: 'GET',
  });
}
