/**
 * M-ORC-05 — 模板仓储抽象（TemplateRepository）。
 *
 * 组合模型：ConfigServiceImpl 通过构造器注入 TemplateRepository（依赖倒置），
 * 本包提供内存实现（Map）；真实 RDS MySQL 持久化留给集成阶段（组合根接线）。
 */

import type { FlowTemplate } from '@dlc/contracts';

export interface TemplateRepository {
  /** 保存模板（id@version 幂等覆盖） */
  save(template: FlowTemplate): Promise<void>;
  /** 取指定版本（不存在返回 undefined） */
  get(id: string, version: string): Promise<FlowTemplate | undefined>;
  /** 列出模板；不传 id 列出全部；按版本 新→旧 排序 */
  list(id?: string): Promise<FlowTemplate[]>;
  /**
   * 删除指定 id@version（物理删除；F-1004 版本行语义）。
   * FlowTemplate 无 enabled 字段（契约冻结），故不做软删；不存在时静默成功（幂等）。
   */
  delete(id: string, version: string): Promise<void>;
}

const KEY_SEP = '\u0000';

function keyOf(id: string, version: string): string {
  return `${id}${KEY_SEP}${version}`;
}

/** 简单语义化版本比较（v1.2.3 / 1.2.3）；无法解析时退化为字符串比较 */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (pa !== undefined && pb !== undefined) {
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
      const x = pa[i] ?? 0;
      const y = pb[i] ?? 0;
      if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function parseVersion(v: string): number[] | undefined {
  const m = /^v?(\d+(?:\.\d+)*)/.exec(v.trim());
  if (!m) return undefined;
  return (m[1] ?? '').split('.').map((n) => Number.parseInt(n, 10));
}

/**
 * 内存模板仓储（单测/本地运行用；真实 DB 留集成阶段）。
 * get/list 返回深拷贝，防止调用方改坏仓储内数据。
 */
export class InMemoryTemplateRepository implements TemplateRepository {
  private readonly store = new Map<string, FlowTemplate>();

  async save(template: FlowTemplate): Promise<void> {
    this.store.set(keyOf(template.id, template.version), structuredClone(template));
  }

  async get(id: string, version: string): Promise<FlowTemplate | undefined> {
    const found = this.store.get(keyOf(id, version));
    return found === undefined ? undefined : structuredClone(found);
  }

  async list(id?: string): Promise<FlowTemplate[]> {
    const all = [...this.store.values()];
    const filtered = id === undefined ? all : all.filter((t) => t.id === id);
    return filtered
      .map((t) => structuredClone(t))
      .sort((a, b) => compareVersions(b.version, a.version));
  }

  /** 物理删除指定 id@version（Map delete；不存在时静默成功，幂等） */
  async delete(id: string, version: string): Promise<void> {
    this.store.delete(keyOf(id, version));
  }
}
