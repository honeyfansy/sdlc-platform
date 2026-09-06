/**
 * 产物 API 封装（I-27 简版 + MVP 写入测试入口）。
 * GET 返回 ArtifactResolveResult { content, checksum }；
 * POST 返回存储后的 ArtifactRef（含 metaHeader）。
 */
import dlcRequest from '@/utils/request';
import type {
  ArtifactPutInput,
  ArtifactRef,
  ArtifactResolveResult,
} from './typings';

/** GET /api/v1/artifacts/:artifactId → { content, checksum }（查不到 → 404） */
export function getArtifact(artifactId: string): Promise<ArtifactResolveResult> {
  return dlcRequest<ArtifactResolveResult>(
    `/api/v1/artifacts/${encodeURIComponent(artifactId)}`,
    { method: 'GET' },
  );
}

/** POST /api/v1/artifacts（body = ArtifactPutInput { ref, content }）→ 存储后 ArtifactRef */
export function putArtifact(input: ArtifactPutInput): Promise<ArtifactRef> {
  return dlcRequest<ArtifactRef>('/api/v1/artifacts', {
    method: 'POST',
    data: input,
  });
}

/** 产物文件内容（sidecar 工作区读取：encoding=text 原文 / base64 二进制）。 */
export interface ArtifactContent {
  ok: boolean;
  fileName: string;
  size: number;
  encoding: 'text' | 'base64';
  content: string;
  contentType: string;
  mime: string;
}

/** GET /api/v1/projects/:projectId/artifacts/content?stageId=&uri=（sidecar 工作区读文件） */
export function getArtifactContent(
  projectId: string,
  stageId: string,
  uri: string,
): Promise<ArtifactContent> {
  const qs = new URLSearchParams({ stageId, uri });
  return dlcRequest<ArtifactContent>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/artifacts/content?${qs.toString()}`,
    { method: 'GET' },
  );
}

/** 把产物内容转成可下载 Blob（base64 解码 / 文本按原 mime）。 */
export function artifactContentToBlob(content: ArtifactContent): Blob {
  if (content.encoding === 'base64') {
    const bytes = Uint8Array.from(atob(content.content), (c) => c.charCodeAt(0));
    return new Blob([bytes], { type: content.contentType || 'application/octet-stream' });
  }
  return new Blob([content.content], {
    type: content.contentType || 'text/plain;charset=utf-8',
  });
}

/**
 * 计算内容 SHA-256 十六进制摘要（checksum 缺省自动填充）。
 * Web Crypto 仅在安全上下文可用（localhost 满足）；降级为 FNV-1a 32 位占位摘要。
 */
export async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const cryptoObj: Crypto | undefined =
    typeof crypto !== 'undefined' ? crypto : undefined;
  if (cryptoObj && cryptoObj.subtle) {
    try {
      const digest = await cryptoObj.subtle.digest('SHA-256', data);
      return Array.from(new Uint8Array(digest), (b) =>
        b.toString(16).padStart(2, '0'),
      ).join('');
    } catch {
      // 继续走降级路径
    }
  }
  let hash = 0x811c9dc5;
  for (const byte of data) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193);
  }
  return `fnv1a-${(hash >>> 0).toString(16).padStart(8, '0')}`;
}
