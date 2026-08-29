/**
 * @dlc/orc-human — 人工把关挂起登记簿（MVP：内存 pending 队列）
 *
 * 定位：M-ORC-03 的"登记"侧状态。只登记/查询"人工把关挂起请求"，**不写 StageState**（AT-3：
 * 状态转移执行归 orc-flow；本注册表是编排侧的进程内登记簿，供应用层查询/路由/超时扫描）。
 *
 * 持久化边界（契约#4）：数天级挂起由 Temporal Signal/Update 零资源挂起承载、
 * pipeline.json `needs-review + prevStatus` 由 orc-flow 写入（本包不碰）；本注册表
 * 在 MVP 阶段为内存实现，进程重启即失 —— 集成阶段可替换为 DB 租约/队列实现，接口不变。
 */

import type { HumanGateRequest } from '@dlc/contracts-internal';

export type PendingGateResolution = 'pending' | 'resolved';

/** 一条人工把关挂起登记 */
export interface PendingGateEntry {
  /** 唯一键：{projectId}::{stageId}::{artifactId} */
  key: string;
  request: HumanGateRequest;
  resolution: PendingGateResolution;
  /** 登记时刻（epoch ms） */
  createdAt: number;
  /** 决策落地（上层调用 resolve）后填充 */
  resolvedAt?: number;
}

/** 挂起登记唯一键（同一项目同一阶段同一产物只允许一条挂起） */
export function pendingGateKey(projectId: string, stageId: string, artifactId: string): string {
  return `${projectId}::${stageId}::${artifactId}`;
}

/**
 * 内存 pending 队列：enqueue / list / peek / get（任务要求的最小集）+ resolve / 计数。
 * - enqueue 幂等：同 key 已挂起 → 返回原条目，不重复入队（防 orc-flow 重复触发堆积）。
 * - peek 返回**最早挂起且未决**的条目（FIFO，跳过已 resolved）。
 */
export class HumanGatePendingRegistry {
  private readonly entries = new Map<string, PendingGateEntry>();
  private readonly order: string[] = [];

  /** 登记（幂等：同 key 已挂起直接返回原条目）。返回该 key 的条目（新登记或已存在）。 */
  enqueue(request: HumanGateRequest, createdAt = Date.now()): PendingGateEntry {
    const key = pendingGateKey(request.projectId, request.stageId, request.artifactId);
    const existing = this.entries.get(key);
    if (existing) {
      return existing;
    }
    const entry: PendingGateEntry = { key, request, resolution: 'pending', createdAt };
    this.entries.set(key, entry);
    this.order.push(key);
    return entry;
  }

  /** 全部条目（含已 resolved），按入队顺序（FIFO） */
  list(): PendingGateEntry[] {
    return this.order
      .map((key) => this.entries.get(key))
      .filter((entry): entry is PendingGateEntry => entry !== undefined);
  }

  /** 队首（最早挂起且未决）条目；空队或全部已决 → undefined */
  peek(): PendingGateEntry | undefined {
    for (const key of this.order) {
      const entry = this.entries.get(key);
      if (entry && entry.resolution === 'pending') {
        return entry;
      }
    }
    return undefined;
  }

  /** 按 key 取条目（不区分状态） */
  get(key: string): PendingGateEntry | undefined {
    return this.entries.get(key);
  }

  /** 按 (projectId, stageId, artifactId) 取条目 */
  getByRequest(projectId: string, stageId: string, artifactId: string): PendingGateEntry | undefined {
    return this.entries.get(pendingGateKey(projectId, stageId, artifactId));
  }

  /**
   * 标记已决（orc-flow submitDecision 落地后由上层调用）。幂等；key 不存在 → undefined。
   * 注意：本方法只改登记簿自身状态，**不写 StageState**（AT-3）。
   */
  resolve(key: string, resolvedAt = Date.now()): PendingGateEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      return undefined;
    }
    entry.resolution = 'resolved';
    entry.resolvedAt = resolvedAt;
    return entry;
  }

  /** 未决（pending）条数 */
  get pendingCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.resolution === 'pending') {
        count += 1;
      }
    }
    return count;
  }

  /** 全部登记条数（含已决） */
  get total(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
    this.order.length = 0;
  }
}
