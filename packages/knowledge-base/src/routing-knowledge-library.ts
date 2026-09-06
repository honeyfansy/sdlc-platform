/**
 * @dlc/knowledge-base — RoutingKnowledgeLibrary（按 space 路由的知识库接缝装饰器）。
 *
 * 定位：让不同团队（space）走不同知识库实现（如机票 space → HttpKnowledgeLibrary 远端、
 * 酒店 space → PostgresKnowledgeLibrary、未命中 → fallback）。KnowledgeLibrary 接口与
 * InMemory / Postgres / Http 三个既有实现**零改动** —— 本装饰器只按 space 把调用转发到
 * 具体实现，供组合根（@dlc/api server.ts）注入。
 *
 * 路由规则：
 *  - 匹配：space 做 trim 后**精确匹配**（大小写敏感，不做归一/包含）。routes 有序，命中
 *    第一个 space 相等项；未命中任何 route → fallback（例如平台级空间 dlc-learning 固定走
 *    fallback，只要 routes 未配置该 space —— quality-archive 学习闭环无需改动）。
 *  - 强制显式 space：接口本就不带 space 的方法（get / search / searchSemantic）在多路由下
 *    无法定位目标库 → 直接抛错（要求显式 space）；**只有 fallback（routes 为空）时**才允许
 *    无 space 调用，直接转发 fallback（等价于未启用按空间分流）。
 *  - 带 space 参数的方法（save/list/count/writeBack/submitImport）始终 resolve(space) 转发；
 *    importQueue / approveImport / sampleAudit 无 space 携带 → 同 get/search 规则。
 *
 * 带 space 的窄能力（本 class 独有，**非 KnowledgeLibrary 接口成员**）：
 *  - getInSpace(space, id)               —— resolve(space).get(id)
 *  - searchInSpace(space, q)             —— resolve(space).search(q)
 *  - importQueueInSpace(space)           —— resolve(space).importQueue()
 *  - approveImportInSpace(space, ids)    —— resolve(space).approveImport(ids)
 *  - sampleAuditInSpace(space, rate?)    —— resolve(space).sampleAudit(rate)
 *  供 api 层在「接口无 space 但调用上下文有 space」时做鸭子类型判别后使用
 *  （见 @dlc/api knowledge-routes.ts 的 scoped 适配），避免改动 KnowledgeLibrary 签名。
 *
 * 错误语义：缺 space / 多路由无 space 调用统一抛 Error（message 前缀「知识库路由：」）。
 * 不携带 HTTP statusCode —— HTTP 400 由 api 路由层在入口处强制校验（space query/body 必填）。
 *
 * 依赖边界：仅 import 本包类型，不依赖任何 orc-* 包（与其余三个实现同级叶子）。
 */
import type {
  KnowledgeEntry,
  KnowledgeImportItem,
  KnowledgeLibrary,
  KnowledgeListFilter,
  KnowledgeWriteBack,
} from './index.js';

/** 单条 space 路由：space（trim 后精确匹配）→ 该 space 走的具体知识库实现。 */
export interface KnowledgeRoute {
  space: string;
  library: KnowledgeLibrary;
}

/** RoutingKnowledgeLibrary 构造入参。 */
export interface RoutingKnowledgeLibraryOptions {
  /** 有序路由表；按 space 命中第一个匹配项。留空 = 未启用按空间分流（纯 fallback 代理）。 */
  routes: KnowledgeRoute[];
  /** 未命中任何 route 的 space 走该实现（平台级空间 dlc-learning 等固定落这里）。 */
  fallback: KnowledgeLibrary;
}

/** 「space 必填 / 多路由下无 space 无法定位」的统一错误。 */
export class KnowledgeRoutingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KnowledgeRoutingError';
  }
}

const NO_SPACE_MESSAGE =
  '知识库路由：space 必填（已配置按空间分流，缺失无法定位目标实现）';
const NO_SPACE_CAPABLE_MESSAGE =
  '知识库路由：该方法无 space 参数，且已配置多条 space 路由，无法定位目标实现 —— 请使用带显式 space 的调用（getInSpace / searchInSpace / list({space}) 等）';

/** 构造期 route.space 归一（trim + 非空校验），避免每次 resolve 重复 trim。 */
function normalizeRoute(route: KnowledgeRoute, index: number): KnowledgeRoute {
  const space = route.space.trim();
  if (space === '') {
    throw new KnowledgeRoutingError(`知识库路由：routes[${index}].space 不能为空`);
  }
  return { space, library: route.library };
}

/**
 * 按 space 路由的知识库装饰器（KnowledgeLibrary 接缝）。
 *
 * 覆盖规则（详见文件头）：
 *  - resolve(space)：缺失/空白 → 抛错；命中 routes → 对应实现；未命中 → fallback。
 *  - 带 space 的方法直接 resolve 转发；无 space 方法（get/search/searchSemantic/
 *    importQueue/approveImport/sampleAudit）在多路由时抛错、仅 fallback 时转发。
 */
export class RoutingKnowledgeLibrary implements KnowledgeLibrary {
  private readonly routes: KnowledgeRoute[];
  private readonly fallback: KnowledgeLibrary;

  constructor(options: RoutingKnowledgeLibraryOptions) {
    this.routes = options.routes.map(normalizeRoute);
    this.fallback = options.fallback;
  }

  // =========================================================================
  // 路由核心：resolve + 多路由守卫
  // =========================================================================

  /** space → 目标实现：缺失/空白抛错；命中 routes 返回对应实现；未命中 → fallback。 */
  private resolve(space?: string): KnowledgeLibrary {
    const s = space?.trim();
    if (s === undefined || s === '') {
      throw new KnowledgeRoutingError(NO_SPACE_MESSAGE);
    }
    for (const route of this.routes) {
      if (route.space === s) return route.library;
    }
    return this.fallback;
  }

  /** 无 space 能力方法的多路由守卫：多路由 → 抛错；仅 fallback → 返回 fallback。 */
  private requireSingleTarget(method: string): KnowledgeLibrary {
    if (this.routes.length > 0) {
      throw new KnowledgeRoutingError(`${method}: ${NO_SPACE_CAPABLE_MESSAGE}`);
    }
    return this.fallback;
  }

  // =========================================================================
  // 带 space 参数的方法（接口成员）→ resolve(space) 转发
  // =========================================================================

  /** 保存整合内容条目 → resolve(entry.space).save(entry)。 */
  async save(entry: KnowledgeEntry): Promise<KnowledgeEntry> {
    return this.resolve(entry.space).save(entry);
  }

  /** 分页列表 → resolve(filter.space).list(filter)；filter.space 缺失即抛错。 */
  async list(filter: KnowledgeListFilter = {}): Promise<KnowledgeEntry[]> {
    return this.resolve(filter.space).list(filter);
  }

  /** 命中数 → 同 list：resolve(filter.space).count(filter)；filter.space 缺失即抛错。 */
  async count(filter: KnowledgeListFilter = {}): Promise<number> {
    return this.resolve(filter.space).count(filter);
  }

  /** AI 写回 → resolve(w.space).writeBack(w)。 */
  async writeBack(w: KnowledgeWriteBack): Promise<KnowledgeEntry> {
    return this.resolve(w.space).writeBack(w);
  }

  /**
   * 提交导入清单 → 取 items[0].space 作为路由键后整批转发。
   * 约定：同批 items 应属同一 space（不同 space 时以首项为准，调用方应拆分批次）；
   * 空数组直接返回 []（无转发，避免空批打到底层）。
   */
  async submitImport(items: KnowledgeImportItem[]): Promise<string[]> {
    if (items.length === 0) return [];
    const first = items[0]!; // 上方 length>0 已保证首项存在
    return this.resolve(first.space).submitImport(items);
  }

  // =========================================================================
  // 无 space 参数的方法（接口成员）→ 多路由守卫：多路由抛错 / 仅 fallback 转发
  // =========================================================================

  /** 按 id 取条目：接口无 space —— 多路由时无法定位 → 抛错；仅 fallback → 转发。 */
  async get(id: string): Promise<KnowledgeEntry | undefined> {
    return this.requireSingleTarget('get(id)').get(id);
  }

  /** 关键词检索：接口无 space —— 同 get：多路由抛错 / 仅 fallback 转发。 */
  async search(query: string): Promise<KnowledgeEntry[]> {
    return this.requireSingleTarget('search(q)').search(query);
  }

  /** 语义检索：接口无 space —— 同 get：多路由抛错 / 仅 fallback 转发。 */
  async searchSemantic(query: string): Promise<KnowledgeEntry[]> {
    return this.requireSingleTarget('searchSemantic(q)').searchSemantic(query);
  }

  /** 导入队列：无 space 携带 —— 同 get：多路由抛错 / 仅 fallback 转发。 */
  async importQueue(): Promise<KnowledgeImportItem[]> {
    return this.requireSingleTarget('importQueue()').importQueue();
  }

  /** 人工 Gate 批准入库：无 space 携带 —— 同 get：多路由抛错 / 仅 fallback 转发。 */
  async approveImport(ids: string[]): Promise<KnowledgeEntry[]> {
    return this.requireSingleTarget('approveImport(ids)').approveImport(ids);
  }

  /** 抽检清单：无 space 携带 —— 同 get：多路由抛错 / 仅 fallback 转发。 */
  async sampleAudit(rate?: number): Promise<KnowledgeImportItem[]> {
    return this.requireSingleTarget('sampleAudit(rate)').sampleAudit(rate);
  }

  // =========================================================================
  // 带 space 的窄能力（class 独有，非 KnowledgeLibrary 接口成员；api 层鸭子判别调用）
  // =========================================================================

  /** 显式 space 的按 id 取条目：resolve(space).get(id)（接口 get 无 space 的适配入口）。 */
  async getInSpace(space: string, id: string): Promise<KnowledgeEntry | undefined> {
    return this.resolve(space).get(id);
  }

  /** 显式 space 的关键词检索：resolve(space).search(query)（接口 search 无 space 的适配入口）。 */
  async searchInSpace(space: string, query: string): Promise<KnowledgeEntry[]> {
    return this.resolve(space).search(query);
  }

  /** 显式 space 的导入队列：resolve(space).importQueue()（接口 importQueue 无 space 的适配入口）。 */
  async importQueueInSpace(space: string): Promise<KnowledgeImportItem[]> {
    return this.resolve(space).importQueue();
  }

  /** 显式 space 的人工 Gate 批准入库：resolve(space).approveImport(ids)（接口 approveImport 无 space 的适配入口）。 */
  async approveImportInSpace(space: string, ids: string[]): Promise<KnowledgeEntry[]> {
    return this.resolve(space).approveImport(ids);
  }

  /** 显式 space 的抽检清单：resolve(space).sampleAudit(rate)（接口 sampleAudit 无 space 的适配入口）。 */
  async sampleAuditInSpace(space: string, rate?: number): Promise<KnowledgeImportItem[]> {
    return this.resolve(space).sampleAudit(rate);
  }
}
