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
  tags?: string[];
  createdAt?: string;
  updatedAt?: string;
}

/** prompt 模板库仓储接口（抽象接缝；InMemory 为缺省实现，集成阶段可换 Postgres）。 */
export interface PromptLibrary {
  /** UPSERT：同 id 覆盖（含版本/内容/标签）。 */
  save(t: PromptTemplate): Promise<void>;
  get(id: string): Promise<PromptTemplate | undefined>;
  /** 按阶段列出（无排序保证；MVP 按插入序）。 */
  listByStage(stageId: string): Promise<PromptTemplate[]>;
  list(): Promise<PromptTemplate[]>;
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
}

export * from './postgres-prompt-library.js';
