/**
 * @dlc/knowledge-base — 知识库 v1（WBS 3.3：G-01 知识库 + G-21 知识导入）。
 *
 * 两层读写规则（原始记录只读 + 整合内容可更新 = 唯一检索入口）：
 *  - 原始记录（G-21 导入清单项 KnowledgeImportItem / AI 写回来源）只读不检索：
 *    保留 provenance（来源引用、置信度），不提供修改入口；
 *  - 整合内容（知识条目 KnowledgeEntry）可更新，是唯一检索入口：list/search 只命中
 *    整合内容，导入项必须经 approveImport 清洗 + 人工 Gate 批准后才能入库成为检索对象。
 *
 * AI 写回三语义（add 新增 / update 覆盖 / merge 合并；永不物理删除 + 来源引用）：
 *  - add    新增条目：总是生成新 id 入库（不查重，查重语义归 merge）；
 *  - update 覆盖：按 entryId 版本覆盖（保留 id/createdAt，刷新 updatedAt），来源引用刷新为最新；
 *  - merge  合并：按「同 title + space」定位覆盖合并（内容取新、来源引用保留原值、tags 取并集），
 *            不存在则退化为 add 新增；永不物理删除 —— 更新只走覆盖，无 delete 入口。
 *
 * 自动标注（scope / expiresAt）：写回/导入时可选标注条目作用域（team/project/org）与过期时间
 * （到期条目检索权重降级/置灰），MVP 仅存储与透传，降级策略留集成阶段。
 *
 * 审核模式可配置（默认人工）：导入走「清洗 → 人工 Gate 批准 → 入库」流水线（approveImport 即
 * 人工 Gate 的批准入口）；自动审核模式（按 space/type 配置审核比例与规则自动放行）留集成阶段。
 *
 * 检索（双轨）：
 *  - search()         关键词匹配 title/content/tags（大小写不敏感，MVP，向后兼容）；
 *  - searchSemantic() 语义近似检索（本地确定性：词干化 + 同义词表 + TF-IDF 余弦，
 *                      见 semantic.ts；真实 embedding/向量检索接向量库留集成阶段）。
 * 检索质量指标（命中率 / NDCG 等）留集成阶段。
 *
 * 与 @dlc/org 同一模式：抽象接口 + InMemory / Postgres 双实现（叶子包，只依赖
 * @dlc/contracts + @dlc/contracts-internal + pg），组合根（@dlc/api）注入真实实现；
 * Postgres 实现见 postgres-knowledge-repository.ts + src/sql/001-knowledge.sql，
 * compose 接线（ensureKnowledgeSchema + 注入 PostgresKnowledgeLibrary）由 @dlc/api 组合根完成。
 */
import type { ArtifactRef } from '@dlc/contracts';
import { rankSemantic } from './semantic.js';
import {
  DEFAULT_CONFIDENCE,
  cleanProjectSpecific,
  now,
  stableHash,
  unionTags,
  uuid,
} from './util.js';

// re-export：cleanProjectSpecific 原本就是本包公共导出（清洗规则），保持公共面稳定。
export { cleanProjectSpecific };
export * from './postgres-knowledge-repository.js';
export * from './http-knowledge-library.js';
// 按 space 路由装饰器（RoutingKnowledgeLibrary + KnowledgeRoute/Options/Error）：
// 组合根据此让不同 team（space）走不同实现（http/Postgres），不改本文件接口与其余实现。
export * from './routing-knowledge-library.js';
// ADR-013 读写分面 + 能力协商：RetrievalProvider（必需）/ CorpusAdmin（可选）/ 命名空间映射表
export * from './provider.js';
// ADR-013 D4：能力感知路由 + 本地兜底
export * from './capability-router.js';
// ADR-013 D1/D3：HTTP 读平面 provider（只要求 /capabilities + /search 两个端点）
export * from './http-retrieval-provider.js';
// F-302：阶段检索策略（人机阶段只读、AI 驱动阶段关闭）
export * from './retrieval-policy.js';

/** 来源引用：支持契约#2 产物 artifactId（ArtifactRef.artifactId）或外部 URL / 文件名。 */
export type KnowledgeSourceRef = string | ArtifactRef['artifactId'];

/** 知识条目（整合内容 = 唯一检索入口；两层读写规则里的「可更新层」）。 */
export interface KnowledgeEntry {
  id: string;
  title: string;
  content: string;
  /** 知识类型（如 guideline / pattern / decision / glossary…）。 */
  type: string;
  /** 知识空间（如 flight / hotel / dlc-common…；空间内检索隔离的基础）。 */
  space: string;
  tags: string[];
  /** 来源引用（产物 artifactId / 外部 URL / 文件名）。 */
  sourceRef: KnowledgeSourceRef;
  /** 置信度 0~1（AI 写回 / 导入时的置信估计）。 */
  confidence: number;
  /** 自动标注：作用域（team / project / org）。 */
  scope?: string;
  /** 自动标注：过期时间 ISO（到期条目检索权重降级/置灰）。 */
  expiresAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** AI 写回三语义（add 新增 / update 覆盖 / merge 合并；永不物理删除 + 来源引用）。 */
export interface KnowledgeWriteBack {
  /** update 目标条目 id（必填）；merge 可选（缺省按 title+space 定位）；add 忽略。 */
  entryId?: string;
  action: 'add' | 'update' | 'merge';
  title: string;
  content: string;
  space: string;
  sourceRef: KnowledgeSourceRef;
  type?: string;
  tags?: string[];
  confidence?: number;
  scope?: string;
  expiresAt?: string;
}

/** G-21 导入清单项（原始记录：只读、不参与检索，人工 Gate 批准后转入整合内容）。 */
export interface KnowledgeImportItem {
  id: string;
  title: string;
  content: string;
  space: string;
  source: string;
  confidence: number;
  type?: string;
  tags?: string[];
  /** 入队时间（submitImport 填充）。 */
  importedAt?: string;
  /** 队列状态：pending 待批准 / approved 已入库 / rejected 已驳回。 */
  status?: 'pending' | 'approved' | 'rejected';
}

export interface KnowledgeListFilter {
  /** 按知识空间过滤（空间隔离的基础）。 */
  space?: string;
  /** 按知识类型过滤。 */
  type?: string;
  /** 服务端分页：条数上限（缺省全量）。 */
  limit?: number;
  /** 服务端分页：偏移（缺省 0）。 */
  offset?: number;
}

/** 知识库仓储接口（抽象接缝；InMemory 为缺省实现，集成阶段可换 Postgres）。 */
export interface KnowledgeLibrary {
  /** 保存整合内容条目（UPSERT：同 id 覆盖；调用方负责填充 id/createdAt/updatedAt）。 */
  save(entry: KnowledgeEntry): Promise<KnowledgeEntry>;
  get(id: string): Promise<KnowledgeEntry | undefined>;
  list(filter?: KnowledgeListFilter): Promise<KnowledgeEntry[]>;
  /** 命中数（分页 total；与 list 同过滤，不含 limit/offset）。 */
  count(filter?: KnowledgeListFilter): Promise<number>;
  /** 关键词检索 title/content/tags（MVP，不接 embedding）。 */
  search(query: string): Promise<KnowledgeEntry[]>;
  /** 语义检索（MVP 本地确定性近似：词干化 + 同义词表 + TF-IDF 余弦；真实 embedding/向量检索留集成阶段）。 */
  searchSemantic(query: string): Promise<KnowledgeEntry[]>;
  /** AI 写回三语义（add 新增 / update 覆盖 / merge 合并；永不物理删除）。 */
  writeBack(w: KnowledgeWriteBack): Promise<KnowledgeEntry>;
  /** 导入队列（原始记录，只读）：未批准/未驳回的待审核项。 */
  importQueue(): Promise<KnowledgeImportItem[]>;
  /** 提交导入清单（入队；同 id 幂等覆盖），返回入队 id 列表。 */
  submitImport(items: KnowledgeImportItem[]): Promise<string[]>;
  /** 人工 Gate 批准入库：清洗 → 批准 → 转入整合内容（原始记录标记 approved）。 */
  approveImport(ids: string[]): Promise<KnowledgeEntry[]>;
  /** 配额导入 + 抽检：返回应抽检的导入项（默认 10%，按 id 哈希确定性取样）。 */
  sampleAudit(rate?: number): Promise<KnowledgeImportItem[]>;
}

// ===========================================================================
// 工具（纯函数）：stableHash / unionTags / now / uuid / DEFAULT_CONFIDENCE /
// cleanProjectSpecific 已抽到 util.ts（InMemory 与 Postgres 双实现共享），见文件头 import。
// ===========================================================================

function cloneEntry(e: KnowledgeEntry): KnowledgeEntry {
  return { ...e, tags: [...e.tags] };
}

function cloneImportItem(i: KnowledgeImportItem): KnowledgeImportItem {
  return { ...i, tags: i.tags ? [...i.tags] : undefined };
}

// ===========================================================================
// InMemory 实现（测试/默认，重启不持久）
// ===========================================================================

/**
 * InMemory 知识库（测试/默认实现，重启不持久）。
 * Postgres 持久化实现见 postgres-knowledge-repository.ts（同 KnowledgeLibrary 接口、
 * 签名零改动，entries / importItems 两张表 + 状态迁移）；组合根（@dlc/api compose）
 * 注入真实实现。
 */
export class InMemoryKnowledgeLibrary implements KnowledgeLibrary {
  /** 整合内容条目（唯一检索入口）。 */
  private readonly entries = new Map<string, KnowledgeEntry>();
  /** 原始导入记录（只读队列；批准后标记 approved 并转入 entries）。 */
  private readonly importItems = new Map<string, KnowledgeImportItem>();

  async save(entry: KnowledgeEntry): Promise<KnowledgeEntry> {
    const saved: KnowledgeEntry = {
      ...entry,
      tags: [...entry.tags],
      createdAt: entry.createdAt ?? now(),
      updatedAt: entry.updatedAt ?? now(),
    };
    this.entries.set(saved.id, saved);
    return cloneEntry(saved);
  }

  async get(id: string): Promise<KnowledgeEntry | undefined> {
    const e = this.entries.get(id);
    return e === undefined ? undefined : cloneEntry(e);
  }

  async list(filter: KnowledgeListFilter = {}): Promise<KnowledgeEntry[]> {
    const offset = filter.offset ?? 0;
    const end = filter.limit !== undefined ? offset + filter.limit : undefined;
    return this.filtered(filter).slice(offset, end).map(cloneEntry);
  }

  async count(filter: KnowledgeListFilter = {}): Promise<number> {
    return this.filtered(filter).length;
  }

  private filtered(filter: KnowledgeListFilter): KnowledgeEntry[] {
    let rows = [...this.entries.values()];
    if (filter.space !== undefined) rows = rows.filter((e) => e.space === filter.space);
    if (filter.type !== undefined) rows = rows.filter((e) => e.type === filter.type);
    return rows;
  }

  async search(query: string): Promise<KnowledgeEntry[]> {
    const q = query.trim().toLowerCase();
    if (q === '') return [];
    return [...this.entries.values()]
      .filter((e) => {
        const haystack = [e.title, e.content, ...e.tags].join('\n').toLowerCase();
        return haystack.includes(q);
      })
      .map(cloneEntry);
  }

  async searchSemantic(query: string): Promise<KnowledgeEntry[]> {
    // 本地确定性语义近似（词干化 + 同义词表 + TF-IDF 余弦，见 semantic.ts）；
    // 真实 embedding / 向量检索（接向量库）留集成阶段。
    return rankSemantic(query, [...this.entries.values()]);
  }

  async writeBack(w: KnowledgeWriteBack): Promise<KnowledgeEntry> {
    if (w.action === 'add') return this.writeBackAdd(w);
    if (w.action === 'update') return this.writeBackUpdate(w);
    return this.writeBackMerge(w);
  }

  async importQueue(): Promise<KnowledgeImportItem[]> {
    return [...this.importItems.values()]
      .filter((i) => i.status !== 'approved' && i.status !== 'rejected')
      .map(cloneImportItem);
  }

  async submitImport(items: KnowledgeImportItem[]): Promise<string[]> {
    const t = now();
    const ids: string[] = [];
    for (const item of items) {
      if (item.id.trim() === '') {
        throw new Error('导入项 id 不能为空');
      }
      const queued: KnowledgeImportItem = {
        ...item,
        id: item.id,
        tags: item.tags ? [...item.tags] : [],
        status: 'pending',
        importedAt: item.importedAt ?? t,
      };
      this.importItems.set(item.id, queued);
      ids.push(item.id);
    }
    return ids;
  }

  async approveImport(ids: string[]): Promise<KnowledgeEntry[]> {
    const approved: KnowledgeEntry[] = [];
    for (const id of ids) {
      const item = this.importItems.get(id);
      // 不存在/已批准：幂等跳过（人工 Gate 重复批准不重复入库）
      if (item === undefined || item.status === 'approved') continue;
      const t = now();
      const entry: KnowledgeEntry = {
        id: uuid(),
        title: item.title,
        // 清洗（去「项目特定信息」）在人工 Gate 批准入库前执行
        content: cleanProjectSpecific(item.content),
        type: item.type ?? 'general',
        space: item.space,
        tags: item.tags ? [...item.tags] : [],
        sourceRef: item.source,
        confidence: item.confidence,
        createdAt: t,
        updatedAt: t,
      };
      this.entries.set(entry.id, entry);
      this.importItems.set(id, { ...item, status: 'approved' });
      approved.push(cloneEntry(entry));
    }
    return approved;
  }

  /** 配额导入 + 抽检：按 id 哈希确定性取样（默认 10%），返回应抽检的待审核导入项。 */
  async sampleAudit(rate = 0.1): Promise<KnowledgeImportItem[]> {
    const pending = await this.importQueue();
    if (pending.length === 0 || rate <= 0) return [];
    if (rate >= 1) return pending.map(cloneImportItem);
    const threshold = Math.round(rate * 100);
    return pending.filter((item) => stableHash(item.id) % 100 < threshold).map(cloneImportItem);
  }

  // =========================================================================
  // 写回三语义实现（私有；永不物理删除，只走覆盖更新 + updatedAt）
  // =========================================================================

  private writeBackAdd(w: KnowledgeWriteBack): KnowledgeEntry {
    const t = now();
    const entry: KnowledgeEntry = {
      id: uuid(),
      title: w.title,
      content: w.content,
      type: w.type ?? 'general',
      space: w.space,
      tags: w.tags ? [...w.tags] : [],
      sourceRef: w.sourceRef,
      confidence: w.confidence ?? DEFAULT_CONFIDENCE,
      ...(w.scope !== undefined ? { scope: w.scope } : {}),
      ...(w.expiresAt !== undefined ? { expiresAt: w.expiresAt } : {}),
      createdAt: t,
      updatedAt: t,
    };
    this.entries.set(entry.id, entry);
    return cloneEntry(entry);
  }

  private writeBackUpdate(w: KnowledgeWriteBack): KnowledgeEntry {
    const id = w.entryId;
    if (id === undefined || id.trim() === '') {
      throw new Error('writeBack update 需要 entryId');
    }
    const existing = this.entries.get(id);
    if (existing === undefined) {
      throw new Error(`知识条目不存在: ${id}`);
    }
    const updated: KnowledgeEntry = {
      ...existing,
      title: w.title,
      content: w.content,
      space: w.space,
      sourceRef: w.sourceRef,
      type: w.type ?? existing.type,
      tags: w.tags ? [...w.tags] : [...existing.tags],
      confidence: w.confidence ?? existing.confidence,
      ...(w.scope !== undefined ? { scope: w.scope } : {}),
      ...(w.expiresAt !== undefined ? { expiresAt: w.expiresAt } : {}),
      updatedAt: now(),
    };
    this.entries.set(id, updated);
    return cloneEntry(updated);
  }

  private writeBackMerge(w: KnowledgeWriteBack): KnowledgeEntry {
    const existing = [...this.entries.values()].find(
      (e) => e.title === w.title && e.space === w.space,
    );
    // 同 title+space 不存在 → 按 add 语义新增
    if (existing === undefined) return this.writeBackAdd(w);
    const merged: KnowledgeEntry = {
      ...existing,
      content: w.content,
      // 合并保留原来源引用（来源不因合并而丢）；原为空时用新来源
      sourceRef: existing.sourceRef || w.sourceRef,
      type: w.type ?? existing.type,
      tags: unionTags(existing.tags, w.tags),
      confidence: w.confidence ?? existing.confidence,
      ...(w.scope !== undefined ? { scope: w.scope } : {}),
      ...(w.expiresAt !== undefined ? { expiresAt: w.expiresAt } : {}),
      updatedAt: now(),
    };
    this.entries.set(existing.id, merged);
    return cloneEntry(merged);
  }
}
