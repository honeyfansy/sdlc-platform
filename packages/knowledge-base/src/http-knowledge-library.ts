/**
 * @dlc/knowledge-base — HttpKnowledgeLibrary（KnowledgeLibrary 接缝的远端 HTTP 实现）。
 *
 * 定位：与 InMemoryKnowledgeLibrary / PostgresKnowledgeLibrary 同接口（签名零改动）的第三种
 * 实现 —— 把知识库 CRUD / 检索 / 写回 / 导入全部转发给远端知识库服务（组合根按
 * DLC_KNOWLEDGE_IMPL=http 注入，见 @dlc/api server.ts）。本实现只做协议搬运：请求拼 URL/
 * JSON body、带可选 Bearer 鉴权；InMemory/Postgres 里承载的业务语义（UPSERT、approveImport
 * 清洗 + 状态迁移、sampleAudit 确定性抽检等）由远端服务端负责，本客户端不重复实现。
 *
 * ⚠️ 骨架说明（重要）：真实知识库 HTTP 契约尚未确定。本文件的方法签名与路径是**约定骨架**
 * （统一前缀 /v1/knowledge/...，方法签名与 KnowledgeLibrary 接口一一对应）——
 * 真实知识库 HTTP 契约确定后可能需调整路径/字段映射（响应若为 {items}/{data} 包装或字段
 * 命名不同，需同步调整本文件解析处或让服务端对齐）。在契约确定前，任何 2xx 但结构不匹配
 * 的响应都会抛 KnowledgeProtocolError，便于尽早暴露契约偏差。
 *
 * 错误语义（与 @dlc/tool-client SidecarHttpClient 对齐）：
 *   - 非 2xx        → 抛 KnowledgeHttpError（携带 statusCode：供上层 httpStatusForError
 *                     风格映射 [400,600) → 对应 HTTP 状态，见 @dlc/api app.ts）。
 *   - 2xx 响应体非法 → 抛 KnowledgeProtocolError（非 JSON / 结构不符返回类型）。
 *   - 网络错误      → fetch 拒绝原样上抛（调用方自行处理）。
 *
 * 依赖边界（AT-1）：仅 import 本包类型 + Node 全局 fetch（Node >= 24），不依赖任何 orc-* 包。
 */
import type {
  KnowledgeEntry,
  KnowledgeImportItem,
  KnowledgeLibrary,
  KnowledgeListFilter,
  KnowledgeWriteBack,
} from './index.js';

/** 远端知识库 HTTP 服务地址（如 http://knowledge-svc:8080）。 */
export interface HttpKnowledgeLibraryOptions {
  /** 远端知识库 baseUrl（必填；尾部斜杠自动归一，避免双斜杠路径）。 */
  baseUrl: string;
  /** 可选 Bearer token：存在（且非空）时每个请求带 Authorization: Bearer <token>。 */
  token?: string;
  /** fetch 实现注入（缺省 Node 全局 fetch；单测 mock 用，不起真实远端）。 */
  fetchImpl?: typeof fetch;
}

/** 远端知识库非 2xx 调用失败：携带 statusCode（上层 httpStatusForError 直接映射）与响应体摘要。 */
export class KnowledgeHttpError extends Error {
  /** HTTP 状态码（400~599；供 httpStatusForError 风格上层映射）。 */
  readonly statusCode: number;
  /** 响应体摘要（截断到 500 字符；空体给占位说明）。 */
  readonly body: string;

  constructor(statusCode: number, body: string) {
    super(`Knowledge HTTP ${statusCode}: ${body}`);
    this.name = 'KnowledgeHttpError';
    this.statusCode = statusCode;
    this.body = body;
  }
}

/** 远端知识库 2xx 但响应体非法（非 JSON / 结构不符返回类型）—— 契约偏差防线。 */
export class KnowledgeProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KnowledgeProtocolError';
  }
}

const BODY_SUMMARY_MAX = 500;

/** baseUrl 尾部斜杠归一（'http://h:8080/' → 'http://h:8080'，避免双斜杠路径）。 */
function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

/** unknown → 人读的类型描述（错误消息用）。 */
function kindOf(data: unknown): string {
  if (data === null) return 'null';
  if (Array.isArray(data)) return 'array';
  return typeof data;
}

/** 非 2xx 时读取响应体摘要（截断；空体给占位说明）。 */
async function readBodySummary(res: Response): Promise<string> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    text = '';
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) return '(empty body)';
  return trimmed.length > BODY_SUMMARY_MAX ? `${trimmed.slice(0, BODY_SUMMARY_MAX)}…` : trimmed;
}

/**
 * 知识库远端 HTTP 客户端（KnowledgeLibrary 接缝实现）。
 *
 * 请求路径约定（骨架，真实契约确定后可能调整）：
 *   save(entry)        → POST /v1/knowledge                       body = entry
 *   get(id)            → GET  /v1/knowledge/{id}
 *   list(filter)       → GET  /v1/knowledge?space=&type=&limit=&offset=
 *   count(filter)      → GET  /v1/knowledge/count?space=&type=
 *   search(q)          → GET  /v1/knowledge/search?q=
 *   searchSemantic(q)  → GET  /v1/knowledge/search/semantic?q=
 *   writeBack(w)       → POST /v1/knowledge/write-back             body = w
 *   importQueue()      → GET  /v1/knowledge/import-queue
 *   submitImport(items)→ POST /v1/knowledge/import                 body = { items }
 *   approveImport(ids) → POST /v1/knowledge/import/approve         body = { ids }
 *   sampleAudit(rate?) → GET  /v1/knowledge/import/sample-audit?rate=
 *
 * 响应约定：单条目方法（save/get/writeBack）期望 JSON 对象；数组方法期望 JSON 数组
 * （submitImport 为 string[]，其余为条目/导入项对象数组）；count 期望 JSON number；
 * get 对 null/undefined 响应归一为 undefined。条目字段级校验待真实契约确定后收紧，
 * 目前仅做容器结构校验（对象/数组/数字）。
 */
export class HttpKnowledgeLibrary implements KnowledgeLibrary {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpKnowledgeLibraryOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** 保存整合内容条目（远端 UPSERT；服务端负责 id/createdAt/updatedAt 落库语义）。 */
  async save(entry: KnowledgeEntry): Promise<KnowledgeEntry> {
    return this.parseEntry(
      await this.send('POST', '/v1/knowledge', { body: entry }),
      'save() 期望 JSON 对象响应（KnowledgeEntry）',
    );
  }

  /** 按 id 取整合内容条目；null/undefined 响应归一为 undefined。 */
  async get(id: string): Promise<KnowledgeEntry | undefined> {
    const data = await this.send('GET', `/v1/knowledge/${encodeURIComponent(id)}`);
    if (data === null || data === undefined) return undefined;
    return this.parseEntry(data, `get(${id}) 期望 JSON 对象响应（KnowledgeEntry）`);
  }

  /** 分页列表（space/type 过滤；limit/offset 仅存在时进 query）。 */
  async list(filter: KnowledgeListFilter = {}): Promise<KnowledgeEntry[]> {
    const data = await this.send('GET', '/v1/knowledge', {
      query: {
        space: filter.space,
        type: filter.type,
        limit: filter.limit,
        offset: filter.offset,
      },
    });
    return this.parseEntries(data, 'list() 期望 JSON 数组响应（KnowledgeEntry[]）');
  }

  /** 命中数（与 list 同过滤，不含 limit/offset）。 */
  async count(filter: KnowledgeListFilter = {}): Promise<number> {
    const data = await this.send('GET', '/v1/knowledge/count', {
      query: { space: filter.space, type: filter.type },
    });
    if (typeof data !== 'number' || !Number.isFinite(data)) {
      throw new KnowledgeProtocolError(`count() 期望 JSON number 响应，实际 ${kindOf(data)}`);
    }
    return data;
  }

  /** 关键词检索（远端实现；MVP 关键词匹配，语义检索见 searchSemantic）。 */
  async search(query: string): Promise<KnowledgeEntry[]> {
    const data = await this.send('GET', '/v1/knowledge/search', { query: { q: query } });
    return this.parseEntries(data, 'search() 期望 JSON 数组响应（KnowledgeEntry[]）');
  }

  /** 语义检索（远端实现；真实 embedding/向量检索能力取决于远端服务）。 */
  async searchSemantic(query: string): Promise<KnowledgeEntry[]> {
    const data = await this.send('GET', '/v1/knowledge/search/semantic', { query: { q: query } });
    return this.parseEntries(data, 'searchSemantic() 期望 JSON 数组响应（KnowledgeEntry[]）');
  }

  /** AI 写回三语义（add/update/merge 语义由远端服务端实现）。 */
  async writeBack(w: KnowledgeWriteBack): Promise<KnowledgeEntry> {
    return this.parseEntry(
      await this.send('POST', '/v1/knowledge/write-back', { body: w }),
      'writeBack() 期望 JSON 对象响应（KnowledgeEntry）',
    );
  }

  /** 导入队列（原始记录，只读）：未批准/未驳回的待审核项。 */
  async importQueue(): Promise<KnowledgeImportItem[]> {
    const data = await this.send('GET', '/v1/knowledge/import-queue');
    return this.parseImportItems(data, 'importQueue() 期望 JSON 数组响应（KnowledgeImportItem[]）');
  }

  /** 提交导入清单（入队；服务端负责同 id 幂等覆盖），返回入队 id 列表。 */
  async submitImport(items: KnowledgeImportItem[]): Promise<string[]> {
    const data = await this.send('POST', '/v1/knowledge/import', { body: { items } });
    if (!Array.isArray(data) || data.some((id) => typeof id !== 'string')) {
      throw new KnowledgeProtocolError(
        `submitImport() 期望 JSON 数组响应（string[] 入队 id），实际 ${kindOf(data)}`,
      );
    }
    return data as string[];
  }

  /** 人工 Gate 批准入库（清洗 → 批准 → 转整合内容，语义在远端服务端），返回入库条目。 */
  async approveImport(ids: string[]): Promise<KnowledgeEntry[]> {
    const data = await this.send('POST', '/v1/knowledge/import/approve', { body: { ids } });
    return this.parseEntries(data, 'approveImport() 期望 JSON 数组响应（KnowledgeEntry[]）');
  }

  /** 配额导入 + 抽检：返回应抽检的导入项（rate 缺省由远端决定，通常 10%）。 */
  async sampleAudit(rate?: number): Promise<KnowledgeImportItem[]> {
    const data = await this.send('GET', '/v1/knowledge/import/sample-audit', {
      query: { rate },
    });
    return this.parseImportItems(data, 'sampleAudit() 期望 JSON 数组响应（KnowledgeImportItem[]）');
  }

  // =========================================================================
  // 内部：统一请求 helper + 结构解析
  // =========================================================================

  /**
   * 统一请求：拼 URL（baseUrl + path + 可选 query）、带 Authorization（token 存在时）、
   * POST 携带 JSON body；非 2xx 抛 KnowledgeHttpError；2xx 响应体解析为 JSON
   * （非法 JSON 抛 KnowledgeProtocolError）。返回解析后的 unknown，由各方法做结构断言。
   *
   * 真实知识库 HTTP 契约确定后可能需调整路径/字段映射 —— 届时优先改本 helper 的请求装配
   * 与各方法的结构断言，方法签名（KnowledgeLibrary 接缝）保持不变。
   */
  private async send(
    method: 'GET' | 'POST',
    path: string,
    opts: { query?: Record<string, string | number | undefined>; body?: unknown } = {},
  ): Promise<unknown> {
    const qs = buildQueryString(opts.query);
    const url = qs === '' ? `${this.baseUrl}${path}` : `${this.baseUrl}${path}?${qs}`;
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.token !== undefined && this.token !== '') {
      headers['authorization'] = `Bearer ${this.token}`;
    }
    if (opts.body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    const res = await this.fetchImpl(url, {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    if (!res.ok) {
      throw new KnowledgeHttpError(res.status, await readBodySummary(res));
    }
    try {
      return await res.json();
    } catch (cause) {
      throw new KnowledgeProtocolError(
        `${method} ${path} 2xx 响应体不是合法 JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }

  private parseEntry(data: unknown, ctx: string): KnowledgeEntry {
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      throw new KnowledgeProtocolError(`${ctx}，实际 ${kindOf(data)}`);
    }
    return data as KnowledgeEntry;
  }

  private parseEntries(data: unknown, ctx: string): KnowledgeEntry[] {
    if (!Array.isArray(data)) {
      throw new KnowledgeProtocolError(`${ctx}，实际 ${kindOf(data)}`);
    }
    return data as KnowledgeEntry[];
  }

  private parseImportItems(data: unknown, ctx: string): KnowledgeImportItem[] {
    if (!Array.isArray(data)) {
      throw new KnowledgeProtocolError(`${ctx}，实际 ${kindOf(data)}`);
    }
    return data as KnowledgeImportItem[];
  }
}

/** 把可选 query 记录组装为 query string（undefined 值跳过；无任何键时返回空串）。 */
function buildQueryString(query: Record<string, string | number | undefined> | undefined): string {
  if (query === undefined) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return params.toString();
}
