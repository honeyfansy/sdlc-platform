/**
 * 阶段文档 API 封装（对应 @dlc/api 的 stage-document-routes，缺口②：人上传/粘贴文档到阶段）。
 *
 * 字段对齐 packages/contracts/src/generated/types.ts 的 StageDocument（前端本地类型，
 * 不 import 后端包 —— 见 services/typings.d.ts 解耦约定）。
 */
import dlcRequest from '@/utils/request';

/** 人上传/粘贴的阶段文档（契约已冻结，只消费）。 */
export interface StageDocument {
  id: string;
  requirementId: string;
  stageId: string;
  title: string;
  content: string;
  /** paste=粘贴文本框 / file=上传文件（二选一）。 */
  contentType: 'paste' | 'file';
  uploadedBy: string;
  uploadedAt: string;
  /** 版本号（v1、v2…；服务端按阶段自动递增）。 */
  version?: string;
}

/** POST .../documents 请求体（id/version/uploadedAt 服务端生成，不传）。 */
export interface StageDocumentInput {
  title: string;
  content: string;
  contentType: 'paste' | 'file';
  uploadedBy: string;
}

const pathOf = (requirementId: string, stageId: string): string =>
  `/api/v1/requirements/${encodeURIComponent(requirementId)}/stages/${encodeURIComponent(stageId)}/documents`;

/** POST .../documents：上传（file）/ 粘贴（paste）文档（追加式历史，version 自动递增）。 */
export function uploadStageDocument(
  requirementId: string,
  stageId: string,
  input: StageDocumentInput,
): Promise<StageDocument> {
  return dlcRequest<StageDocument>(pathOf(requirementId, stageId), {
    method: 'POST',
    data: input,
  });
}

/** GET .../documents：该需求该阶段的全部文档历史（新→旧）。 */
export function listStageDocuments(requirementId: string, stageId: string): Promise<StageDocument[]> {
  return dlcRequest<StageDocument[]>(pathOf(requirementId, stageId), { method: 'GET' });
}

/** GET .../documents/latest：当前阶段文档（不存在 → 404，调用方 catch 处理）。 */
export function getLatestStageDocument(
  requirementId: string,
  stageId: string,
): Promise<StageDocument> {
  return dlcRequest<StageDocument>(`${pathOf(requirementId, stageId)}/latest`, { method: 'GET' });
}
