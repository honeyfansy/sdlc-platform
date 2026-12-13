/**
 * @dlc/prompt-library — prompt 模板库（WBS 3.6）。
 *
 * prompt 模板库（WBS 3.6）：promptRef → 模板 CRUD；与 StageConfig.promptRef 衔接，
 * 版本管理 + 升级影响评估。
 *
 * 与 @dlc/org 同一模式：抽象接口 PromptLibrary + InMemory 实现（叶子包，只依赖
 * @dlc/contracts + @dlc/contracts-internal），组合根（@dlc/api）注入真实实现。
 * 纯 TS，不跨语言 JSON Schema；无 sql（build 不 cpSync）。
 *
 * 衔接点：StageConfig.promptRef（@dlc/contracts，F-1000 阶段内部配置覆盖）指向模板库
 * 中的模板 id —— 阶段执行体按 promptRef 取模板内容注入上下文；模板版本演进（同 id
 * 不同 version）供升级影响评估（按 id+stageId 关联的引用清单评估变更影响）。
 */
import type { StageConfig } from '@dlc/contracts';

/** 与 StageConfig.promptRef 衔接：promptRef 指向模板库中的模板 id。 */
export type PromptRef = NonNullable<StageConfig['promptRef']>;

/** 模板归属（ADR-014 D2）：platform=平台基线（随版本发布，团队不可改）；team=团队自有版本 */
export type PromptScope = 'platform' | 'team';

/** prompt 模板（WBS 3.6：按阶段组织，id 全局唯一，version 供升级影响评估）。 */
export interface PromptTemplate {
  id: string;
  name: string;
  /** 所属阶段（对应 StageConfig 的 stageKey，如 requirement / architecture / develop / test / document）。 */
  stageId: string;
  /** 模板版本（语义化，如 v1.0.0；同 id 按版本演进）。 */
  version: string;
  /** 模板正文（阶段执行提示词；由 StageConfig.promptRef 引用注入）。 */
  content: string;
  /** 归属层（缺省 team，兼容历史数据） */
  scope?: PromptScope;
  /** fork 来源：团队版本必须能回答「从哪个平台基线的哪个版本复制的」（防止平台改基线静默改团队行为） */
  forkedFrom?: { id: string; version: string };
  tags?: string[];
  createdAt?: string;
  updatedAt?: string;
}

/** fork 入参：只能 fork 成 team scope 的新 id（引用平台模板 id 是被拒绝的用法） */
export interface ForkPromptInput {
  /** 新模板 id（必须全局唯一；不能等于来源 id） */
  id: string;
  /** 新模板名（缺省沿用来源名 + 「（团队）」） */
  name?: string;
}

/** prompt 模板库仓储接口（抽象接缝；InMemory 为缺省实现，集成阶段可换 Postgres）。 */
export interface PromptLibrary {
  /** UPSERT：同 id 覆盖（含版本/内容/标签）。 */
  save(t: PromptTemplate): Promise<void>;
  get(id: string): Promise<PromptTemplate | undefined>;
  /** 按阶段列出（无排序保证；MVP 按插入序）。 */
  listByStage(stageId: string): Promise<PromptTemplate[]>;
  list(): Promise<PromptTemplate[]>;
  /**
   * 从已有模板 fork 成 team 版本（ADR-014 D2）：
   * 平台改基线不会静默改变团队行为——团队选基线时复制，之后各走各的版本。
   * 来源不存在、目标 id 已存在、目标 id 与来源相同 → 抛错（fork 不覆盖、不自我复制）。
   */
  fork(sourceId: string, input: ForkPromptInput): Promise<PromptTemplate>;
}

/**
 * 团队使用前校验（ADR-014 D2 的唯一硬规则）：
 * 团队阶段的 promptRef 只能指向 team scope 模板；直接引用平台模板 id 一律拒绝，
 * 否则平台「升级基线」就会变成对所有团队的远程语义变更。
 */
export function assertTeamUsable(t: PromptTemplate | undefined, ref: string): PromptTemplate {
  if (t === undefined) throw new Error(`prompt 模板不存在: '${ref}'`);
  if ((t.scope ?? 'team') === 'platform') {
    throw new Error(
      `不允许直接引用平台模板 '${ref}'：请先 fork 成 team 版本（fork 后记录 forkedFrom，平台升级不静默改变团队行为）`,
    );
  }
  return t;
}

/** InMemory 实现（测试/默认，重启不持久）。 */
export class InMemoryPromptLibrary implements PromptLibrary {
  private readonly store = new Map<string, PromptTemplate>();

  async save(t: PromptTemplate): Promise<void> {
    this.store.set(t.id, { ...t, tags: t.tags ? [...t.tags] : undefined });
  }

  async get(id: string): Promise<PromptTemplate | undefined> {
    const t = this.store.get(id);
    return t === undefined ? undefined : { ...t, tags: t.tags ? [...t.tags] : undefined };
  }

  async listByStage(stageId: string): Promise<PromptTemplate[]> {
    return [...this.store.values()]
      .filter((t) => t.stageId === stageId)
      .map((t) => ({ ...t, tags: t.tags ? [...t.tags] : undefined }));
  }

  async list(): Promise<PromptTemplate[]> {
    return [...this.store.values()].map((t) => ({ ...t, tags: t.tags ? [...t.tags] : undefined }));
  }

  async fork(sourceId: string, input: ForkPromptInput): Promise<PromptTemplate> {
    const source = this.store.get(sourceId);
    if (source === undefined) throw new Error(`fork 来源模板不存在: '${sourceId}'`);
    if (input.id === sourceId) throw new Error(`fork 目标 id 不能与来源相同: '${sourceId}'`);
    if (this.store.has(input.id)) throw new Error(`fork 目标 id 已存在: '${input.id}'（fork 不覆盖已有模板）`);
    const now = new Date().toISOString();
    const forked: PromptTemplate = {
      id: input.id,
      name: input.name ?? `${source.name}（团队）`,
      stageId: source.stageId,
      version: 'v1.0.0', // 新血缘从 v1 起，与平台基线的版本序列脱钩
      content: source.content,
      scope: 'team',
      forkedFrom: { id: source.id, version: source.version },
      tags: source.tags ? [...source.tags] : undefined,
      createdAt: now,
      updatedAt: now,
    };
    await this.save(forked);
    return forked;
  }
}

export * from './postgres-prompt-library.js';
