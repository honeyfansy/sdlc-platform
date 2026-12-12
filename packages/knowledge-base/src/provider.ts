/**
 * @dlc/knowledge-base — 知识库读写分面 + 能力协商（ADR-013）
 *
 * 为什么拆两个平面：市面上的知识中间件（Dify / RAGFlow / 向量库 / Bedrock KB / 内部 wiki+AI 层）
 * 绝大多数只有「灌库 + 检索」，没有 AI 写回三语义、审批队列、抽检。原 `KnowledgeLibrary` 把
 * 读 + 写 + 治理塞在一个接口里，等于要求每个外部 provider 都实现平台业务语义。
 *
 * 拆法（ADR-013 D1）：
 * - `RetrievalProvider`（必需）：只要 `search` + `capabilities` 就能接入；
 * - `CorpusAdmin`（可选）：`ingest / writeBack / version / archive`；
 *   `approve` **只允许平台实现**（D6：审批权属永远在平台侧，外部 provider 只承担存储与检索）。
 *
 * 返回契约（D2）：`KnowledgeChunk` 来自 `@dlc/contracts`，`embeddingModel + dim` 必填 ——
 * 不同 provider 的 score 不在同一可比域，只做同源排序，不做跨源比较。
 *
 * 能力协商（D3）：`capabilities()` 自述能力，缺 `semantic` 自动降级关键词，缺 `approval`
 * 由平台 Gate 承担，运行期不靠抛错试错。
 */
import type { KnowledgeCapabilities, KnowledgeChunk } from '@dlc/contracts';
import type { KnowledgeEntry, KnowledgeLibrary } from './index.js';

/** 检索请求（统一入参；namespace 由平台的显式映射表给出，不在代码里拼路径） */
export interface RetrievalQuery {
  query: string;
  /** provider 侧命名空间（由 {@link NamespaceMap} 解析后传入） */
  namespace?: string;
  /** 取前 N 个片段（provider 可再按 quota 截断） */
  topK?: number;
  /** 检索模式：auto = 有 semantic 能力就走向量，否则关键词 */
  mode?: 'keyword' | 'semantic' | 'auto';
  /** provider 自定义过滤（透传，不解释） */
  filter?: Record<string, unknown>;
}

/** 读平面：外部知识中间件只需实现这一层 */
export interface RetrievalProvider {
  readonly name: string;
  /** 能力声明（同步或异步；HTTP provider 走 GET /capabilities 后缓存） */
  capabilities(): KnowledgeCapabilities | Promise<KnowledgeCapabilities>;
  search(request: RetrievalQuery): Promise<KnowledgeChunk[]>;
}

/**
 * 写平面（可选）：外部 provider 实现 ingest/writeBack/version/archive。
 *
 * `approve` 有意**不在此接口**：审批是平台 Gate 的职责，外部 provider 即使自述
 * `approval: true` 也不能接管（ADR-013 D6）。平台侧审批走 `KnowledgeLibrary.approveImport`。
 */
export interface CorpusAdmin {
  ingest(documents: CorpusDocument[]): Promise<{ accepted: string[]; rejected: string[] }>;
  writeBack(entry: KnowledgeEntry): Promise<KnowledgeEntry>;
  version(sourceRef: string): Promise<string | undefined>;
  archive(sourceRef: string): Promise<void>;
}

/** 灌库文档（写平面入参，原始记录仍由平台保留 provenance） */
export interface CorpusDocument {
  sourceRef: string;
  text: string;
  title?: string;
  tags?: string[];
  meta?: Record<string, unknown>;
}

/** 平台自带能力基线（InMemory / Postgres / 本地语义检索都满足） */
export const LOCAL_CAPABILITIES: KnowledgeCapabilities = {
  keyword: true,
  semantic: true,
  rerank: false,
  writeback: true,
  approval: true,
  namespace: true,
  versioning: false,
  providerName: 'local',
  embeddingModel: 'local-tfidf',
  dim: 1,
};

/** 仅关键词的降级能力（外部 provider 缺 semantic 时使用） */
export const KEYWORD_ONLY_CAPABILITIES: KnowledgeCapabilities = {
  ...LOCAL_CAPABILITIES,
  semantic: false,
  embeddingModel: 'bm25',
  dim: 1,
  providerName: 'local-keyword',
};

export interface LibraryProviderOptions {
  name?: string;
  capabilities?: KnowledgeCapabilities;
  /** 单个条目的片段大小上限（字符）；超出截断，保证进 prompt 的片段可控 */
  maxChunkChars?: number;
  /** 为空时的默认 topK */
  defaultTopK?: number;
}

/**
 * 把既有 `KnowledgeLibrary` 适配成 `RetrievalProvider`（读平面）。
 *
 * 语义：能力声明含 `semantic` 时走 `searchSemantic`，否则走关键词 `search` —— 这就是 D3 的
 * 「缺 semantic 自动降级」，调用方不用关心 provider 是否支持向量。
 */
export function createLibraryRetrievalProvider(
  library: KnowledgeLibrary,
  options: LibraryProviderOptions = {},
): RetrievalProvider {
  const capabilities = options.capabilities ?? LOCAL_CAPABILITIES;
  const maxChunkChars = options.maxChunkChars ?? 1200;
  const defaultTopK = options.defaultTopK ?? 10;

  return {
    name: options.name ?? capabilities.providerName ?? 'library',
    capabilities: () => capabilities,
    async search(request: RetrievalQuery): Promise<KnowledgeChunk[]> {
      const semantic = capabilities.semantic && request.mode !== 'keyword';
      const entries = semantic
        ? await library.searchSemantic(request.query)
        : await library.search(request.query);
      const topK = request.topK ?? defaultTopK;
      return entries.slice(0, topK).map((entry, index) => toChunk(entry, index, capabilities, maxChunkChars));
    },
  };
}

/** `KnowledgeEntry` → `KnowledgeChunk`（D2 统一返回契约） */
export function toChunk(
  entry: KnowledgeEntry,
  index: number,
  capabilities: KnowledgeCapabilities,
  maxChunkChars = 1200,
): KnowledgeChunk {
  const text = entry.content.length > maxChunkChars ? entry.content.slice(0, maxChunkChars) : entry.content;
  return {
    chunkId: `${entry.id}#${index}`,
    text,
    // 同源排序分：本地实现无相似度输出，用 1 - 名次衰减，只保证同源内单调
    score: 1 / (index + 1),
    sourceRef: String(entry.sourceRef),
    docVersion: entry.updatedAt,
    embeddingModel: capabilities.embeddingModel ?? 'local-tfidf',
    dim: capabilities.dim ?? 1,
    namespace: entry.space,
    meta: { title: entry.title, tags: entry.tags, type: entry.type, confidence: entry.confidence },
  };
}

/**
 * 命名空间映射表（D5）：`space ↔ provider namespace` 显式配置，禁止代码里拼路径。
 *
 * 未映射的 space 直接抛错，而不是猜一个默认前缀 —— 多项目隔离靠这张表，不靠命名习惯。
 */
export class NamespaceMap {
  private readonly bySpace: Map<string, string>;

  constructor(
    entries: Record<string, string>,
    private readonly providerName = 'default',
  ) {
    this.bySpace = new Map(Object.entries(entries).map(([space, ns]) => [space.trim(), ns]));
  }

  resolve(space: string): string {
    const key = space.trim();
    const ns = this.bySpace.get(key);
    if (!ns) {
      throw new Error(`知识库命名空间未映射：space='${key}'（provider=${this.providerName}）`);
    }
    return ns;
  }

  /** 反向查询（审计用：这个 namespace 属于哪个 space） */
  spaceOf(namespace: string): string | undefined {
    for (const [space, ns] of this.bySpace) if (ns === namespace) return space;
    return undefined;
  }

  get size(): number {
    return this.bySpace.size;
  }
}

/** 能力满足性判定：requirement 里列的每个能力都必须为真 */
export function satisfies(
  capabilities: KnowledgeCapabilities,
  requirement: Partial<Pick<KnowledgeCapabilities, 'keyword' | 'semantic' | 'rerank' | 'writeback'>>,
): boolean {
  return (Object.keys(requirement) as Array<keyof typeof requirement>).every((key) => {
    if (key === 'keyword' || key === 'semantic' || key === 'rerank' || key === 'writeback') {
      return capabilities[key] === true;
    }
    return true;
  });
}