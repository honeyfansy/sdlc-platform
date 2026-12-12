/**
 * HTTP 读平面 provider：能力协商（缓存/降级）+ 检索响应归一
 */
import { describe, expect, it } from 'vitest';
import type { KnowledgeCapabilities } from '@dlc/contracts';
import { HttpRetrievalProvider, KnowledgeProviderError } from './index.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const CAPS: KnowledgeCapabilities = {
  keyword: true,
  semantic: true,
  writeback: false,
  approval: false,
  providerName: 'dify',
  embeddingModel: 'bge-m3',
  dim: 1024,
};

describe('HttpRetrievalProvider', () => {
  it('协商能力并在 TTL 内缓存（不重复请求 /capabilities）', async () => {
    let calls = 0;
    const provider = new HttpRetrievalProvider({
      baseUrl: 'https://kb.test/api',
      fetchImpl: async (url) => {
        calls += 1;
        expect(String(url)).toBe('https://kb.test/api/capabilities');
        return jsonResponse(CAPS);
      },
    });
    expect(await provider.capabilities()).toEqual(CAPS);
    expect(await provider.capabilities()).toEqual(CAPS);
    expect(calls).toBe(1);
  });

  it('能力拉取失败 → 降级为仅关键词，不抛错', async () => {
    const provider = new HttpRetrievalProvider({
      baseUrl: 'https://kb.test',
      fetchImpl: async () => jsonResponse({}, 503),
    });
    const caps = await provider.capabilities();
    expect(caps.semantic).toBe(false);
    expect(caps.keyword).toBe(true);
    expect(caps.providerName).toContain('degraded');
  });

  it('搜索：补齐 embeddingModel/dim，透传 meta', async () => {
    const provider = new HttpRetrievalProvider({
      baseUrl: 'https://kb.test',
      fetchImpl: async (url, init) => {
        if (String(url).endsWith('/capabilities')) return jsonResponse(CAPS);
        expect(init?.method).toBe('POST');
        expect(JSON.parse(String(init?.body))).toMatchObject({ query: '退改签', namespace: 'ns-flight', topK: 3 });
        return jsonResponse({ chunks: [{ text: '规则', score: 0.4, sourceRef: 'doc-1', meta: { page: 2 } }] });
      },
    });
    await provider.capabilities();
    const chunks = await provider.search({ query: '退改签', namespace: 'ns-flight', topK: 3 });
    expect(chunks[0]!.chunkId).toContain('http'); // 缺 chunkId → 生成
    expect(chunks[0]!.embeddingModel).toBe('bge-m3');
    expect(chunks[0]!.dim).toBe(1024);
    expect(chunks[0]!.meta).toEqual({ page: 2 });
  });

  it('响应缺 chunks 数组 → KnowledgeProviderError', async () => {
    const provider = new HttpRetrievalProvider({ baseUrl: 'https://kb.test', fetchImpl: async () => jsonResponse({}) });
    await expect(provider.search({ query: 'q' })).rejects.toBeInstanceOf(KnowledgeProviderError);
  });

  it('chunk 缺 text → KnowledgeProviderError（不吞坏数据）', async () => {
    const provider = new HttpRetrievalProvider({
      baseUrl: 'https://kb.test',
      fetchImpl: async () => jsonResponse({ chunks: [{ score: 0.1 }] }),
    });
    await expect(provider.search({ query: 'q' })).rejects.toBeInstanceOf(KnowledgeProviderError);
  });

  it('授权头随请求发送', async () => {
    const seen: string[] = [];
    const provider = new HttpRetrievalProvider({
      baseUrl: 'https://kb.test',
      authToken: 'tkn',
      fetchImpl: async (_url, init) => {
        seen.push((init?.headers as Record<string, string>).authorization ?? '');
        return jsonResponse(CAPS);
      },
    });
    await provider.capabilities();
    expect(seen[0]).toBe('Bearer tkn');
  });
});