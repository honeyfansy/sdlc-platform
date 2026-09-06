/**
 * 阶段文档 API 封装（对应 @dlc/api 的 stage-document-routes，缺口②：人上传/粘贴文档到阶段）。
 *
 * 批次3 #4（多类型/多篇演进）：
 *  - 每阶段可配置多类文档类型 docType（对应 flow 模板阶段 docTypes[].key，如 schema-doc / spec-doc）；
 *  - 同 docType 下可多篇（docKey：同篇多次上传/粘贴共享，篇内版本链 version 递增）；
 *  - 上传（file）docName 用原文件名；粘贴（paste）docName 用自定义标题；
 *  - 旧数据无 docType/docKey → 服务端读回退 docType='default'、docKey=id。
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
  /** 版本号（v1、v2…；服务端按 篇（stageId+docType+docKey）自动递增）。 */
  version?: string;
  /** 文档类型 key（对应 flow 模板阶段 docTypes[].key；缺省 'default'）。 */
  docType?: string;
  /** 篇标识：同一篇多次上传/粘贴共享；缺省 = 自身 id（旧数据单篇单版）。 */
  docKey?: string;
  /** 篇名：上传=原文件名 / 粘贴=自定义标题；缺省回退 title。 */
  docName?: string;
}

/** POST .../documents 请求体（id/version/uploadedAt 服务端生成，不传）。 */
export interface StageDocumentInput {
  title: string;
  content: string;
  contentType: 'paste' | 'file';
  uploadedBy: string;
  /** 文档类型 key；缺省 'default'。 */
  docType?: string;
  /** 篇标识：传了 = 向既有篇追加新版本；缺省 = 新建篇（服务端生成 docKey + version v1）。 */
  docKey?: string;
  /** 篇名（上传=原文件名 / 粘贴=自定义标题）；缺省回退 title。 */
  docName?: string;
}

const pathOf = (requirementId: string, stageId: string): string =>
  `/api/v1/requirements/${encodeURIComponent(requirementId)}/stages/${encodeURIComponent(stageId)}/documents`;

/** POST .../documents：上传（file）/ 粘贴（paste）文档（追加式历史，version 按篇递增）。 */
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

/** GET .../documents：该需求该阶段的全部文档历史（新→旧；前端按 docType/docKey 分组）。 */
export function listStageDocuments(requirementId: string, stageId: string): Promise<StageDocument[]> {
  return dlcRequest<StageDocument[]>(pathOf(requirementId, stageId), { method: 'GET' });
}

/** GET .../documents/latest：当前阶段最新一条（不存在 → 404，调用方 catch 处理；兼容旧用法）。 */
export function getLatestStageDocument(
  requirementId: string,
  stageId: string,
): Promise<StageDocument> {
  return dlcRequest<StageDocument>(`${pathOf(requirementId, stageId)}/latest`, { method: 'GET' });
}
