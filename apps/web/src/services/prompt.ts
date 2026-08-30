/**
 * prompt 模板库 API 封装（对应 @dlc/api 的 /api/v1/prompts/* 路由，G-20 模板库 UI / WBS 5.4）。
 *
 * 模板库与 StageConfig.promptRef 衔接：模板 id 即阶段配置 promptRef 的引用目标
 * （@dlc/contracts F-1000；前端本地类型，不 import 后端包，见 services/typings.d.ts 解耦约定）。
 */
import dlcRequest from '@/utils/request';

/** prompt 模板（WBS 3.6；字段对齐 packages/prompt-library/src/index.ts）。 */
export interface PromptTemplate {
  id: string;
  name: string;
  /** 所属阶段（如 req / arch / dev / test / doc）。 */
  stageId: string;
  /** 模板版本（语义化，如 v1.0.0；同 id 按版本演进，供升级影响评估）。 */
  version: string;
  /** 模板正文（阶段执行提示词，由 StageConfig.promptRef 引用注入）。 */
  content: string;
  tags?: string[];
  createdAt?: string;
  updatedAt?: string;
}

/** GET /api/v1/prompts：全量模板。 */
export function listPrompts(): Promise<PromptTemplate[]> {
  return dlcRequest<PromptTemplate[]>('/api/v1/prompts', { method: 'GET' });
}

/** GET /api/v1/prompts/:id：按 id 取模板（不存在 → 后端 404）。 */
export function getPrompt(id: string): Promise<PromptTemplate> {
  return dlcRequest<PromptTemplate>(`/api/v1/prompts/${encodeURIComponent(id)}`, { method: 'GET' });
}

/** POST /api/v1/prompts：新增/覆盖模板（UPSERT；id/name/stageId/version/content 必填）。 */
export function createPrompt(input: PromptTemplate): Promise<PromptTemplate> {
  return dlcRequest<PromptTemplate>('/api/v1/prompts', { method: 'POST', data: input });
}

/** GET /api/v1/prompts/by-stage/:stageId：按阶段列出模板。 */
export function listPromptsByStage(stageId: string): Promise<PromptTemplate[]> {
  return dlcRequest<PromptTemplate[]>(
    `/api/v1/prompts/by-stage/${encodeURIComponent(stageId)}`,
    { method: 'GET' },
  );
}
