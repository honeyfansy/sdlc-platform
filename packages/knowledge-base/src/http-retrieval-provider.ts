/**
 * @dlc/knowledge-base — HTTP 读平面 provider（ADR-013 D1/D3）
 *
 * 与 `HttpKnowledgeLibrary` 的区别：那个要求外部服务实现 11 个方法（含 AI 写回三语义、
 * 审批队列、抽检）；本类只要两个端点，市面中间件基本都能包一层适配器接上：
 *
 * - `GET  {base}/capabilities` → `KnowledgeCapabilities`（D3 能力协商，结果缓存）
 * - `POST {base}/search`       → `{ chunks: KnowledgeChunk[] }`
 *
 * 降级语义（不靠抛错试错）：
 * - capabilities 拉取失败 → 声明为仅关键词（`semantic=false`）+ `providerName=http-degraded`，
 *   并且下次调用按 TTL 重试，不永久拉黑；
 * - search 失败由调用方（`CapabilityAwareRouter`）兜到本地库，不在本类内部吞错。
 */
import type { KnowledgeCapabilities, KnowledgeChunk } from '@dlc/contracts';
import { KEYWORD_ONLY_CAPABILITIES, type RetrievalProvider, type RetrievalQuery } from './provider.js';

export interface HttpRetrievalProviderOptions {
  /** provider 基址（如 https://kb.internal/api/v1） */
  baseUrl: string;
  name?: string;
  authToken?: string;
  /** 能力缓存 TTL（默认 5 分钟）；到期后重新协商 */
  capabilitiesTtlMs?: number;
  /** 自定义 fetch（测试注入；默认全局 fetch） */
  fetchImpl?: typeof fetch;
  /** 各端点路径覆盖 */
  capabilitiesPath?: string;
  searchPath?: string;
  /** 单次请求超时（默认 5s） */
  timeoutMs?: number;
}

export class KnowledgeProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'KnowledgeProviderError';
  }
}

export class HttpRetrievalProvider implements RetrievalProvider {
  readonly name: string;
  private cached?: { at: number; value: KnowledgeCapabilities };
  private readonly fetchImpl: typeof fetch;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;

  constructor(private readonly options: HttpRetrievalProviderOptions) {
    this.name = options.name ?? 'http';
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.ttlMs = options.capabilitiesTtlMs ?? 5 * 60_000;
    this.timeoutMs = options.timeoutMs ?? 5_000;
  }

  async capabilities(): Promise<KnowledgeCapabilities> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < this.ttlMs) return this.cached.value;
    try {
      const res = await this.request('GET', this.options.capabilitiesPath ?? '/capabilities');
      const value = (await res.json()) as KnowledgeCapabilities;
      this.cached = { at: now, value };
      return value;
    } catch {
      // 协商失败：按仅关键词降级，TTL 后重试（不永久拉黑、不抛错打断主流程）
      const degraded: KnowledgeCapabilities = {
        ...KEYWORD_ONLY_CAPABILITIES,
        providerName: `${this.name}-degraded`,
      };
      this.cached = { at: now, value: degraded };
      return degraded;
    }
  }

  async search(request: RetrievalQuery): Promise<KnowledgeChunk[]> {
    const res = await this.request('POST', this.options.searchPath ?? '/search', {
      query: request.query,
      namespace: request.namespace,
      topK: request.topK,
      mode: request.mode,
      filter: request.filter,
    });
    const body = (await res.json()) as { chunks?: unknown };
    if (!Array.isArray(body.chunks)) {
      throw new KnowledgeProviderError('search 响应缺少 chunks 数组', res.status);
    }
    return body.chunks.map((raw, i) => this.normalizeChunk(raw, i));
  }

  /** 外部返回字段不全时补 embeddingModel/dim（取能力声明），其余缺字段直接报错 */
  private normalizeChunk(raw: unknown, index: number): KnowledgeChunk {
    if (typeof raw !== 'object' || raw === null) {
      throw new KnowledgeProviderError(`chunks[${index}] 不是对象`);
    }
    const r = raw as Record<string, unknown>;
    const chunkId = typeof r.chunkId === 'string' ? r.chunkId : `${this.name}#${index}`;
    const text = typeof r.text === 'string' ? r.text : '';
    if (text === '') throw new KnowledgeProviderError(`chunks[${index}] 缺少 text`);
    const score = typeof r.score === 'number' ? r.score : 0;
    const sourceRef = typeof r.sourceRef === 'string' ? r.sourceRef : '';
    const caps = this.cached?.value;
    return {
      chunkId,
      text,
      score,
      sourceRef,
      docVersion: typeof r.docVersion === 'string' ? r.docVersion : undefined,
      embeddingModel:
        typeof r.embeddingModel === 'string' ? r.embeddingModel : (caps?.embeddingModel ?? 'unknown'),
      dim: typeof r.dim === 'number' ? r.dim : (caps?.dim ?? 1),
      namespace: typeof r.namespace === 'string' ? r.namespace : undefined,
      meta: typeof r.meta === 'object' && r.meta !== null ? (r.meta as Record<string, unknown>) : undefined,
    };
  }

  private async request(method: 'GET' | 'POST', pathname: string, body?: unknown): Promise<Response> {
    const url = `${this.options.baseUrl.replace(/\/+$/, '')}${pathname}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(url, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(this.options.authToken ? { authorization: `Bearer ${this.options.authToken}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new KnowledgeProviderError(`${method} ${pathname} 失败：HTTP ${res.status}`, res.status);
      }
      return res;
    } finally {
      clearTimeout(timer);
    }
  }
}