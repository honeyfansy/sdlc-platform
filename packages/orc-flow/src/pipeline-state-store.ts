/**
 * PipelineStateStore —— pipeline.json（契约#2）状态快照存储抽象（读模型外置第三步）。
 *
 * 定位：**读模型投影**，不是执行源。FlowEngineImpl 在每次状态变更后把 `PipelineJson`
 * 快照持久化到这里；控制面（Dashboard/组合根）通过 `load/list` 从持久层读取，
 * api 重启后仍能还原「最后一次落库」的项目状态视图。
 * - 执行语义/断点续跑仍归 Temporal durable execution（本包不替代）；
 * - 本抽象只保证「状态快照可外置、可查询」，是编排层与 DB 之间的一层薄接缝。
 *
 * 依赖边界（AT-1）：仅 import @dlc/contracts（type）+ node:*。
 */
import type { PipelineJson } from '@dlc/contracts';

/** 状态快照存储接缝（save/load/list；实现：InMemoryPipelineStateStore / PostgresPipelineStateStore）。 */
export interface PipelineStateStore {
  /** 保存/覆盖某项目的 pipeline 快照（同 projectId 幂等覆盖，无需先存在）。 */
  save(projectId: string, pipeline: PipelineJson): Promise<void>;
  /** 读取某项目最新快照；不存在返回 undefined。 */
  load(projectId: string): Promise<PipelineJson | undefined>;
  /** 列出已持久化快照的项目 id（顺序无保证）。 */
  list(): Promise<string[]>;
}

/**
 * 内存实现（MVP / 单测 / 无 DB 环境兜底）：进程内 Map，重启即失——仅用于
 * 语义验证与控制面开发；生产接线用 PostgresPipelineStateStore。
 */
export class InMemoryPipelineStateStore implements PipelineStateStore {
  private readonly snapshots = new Map<string, PipelineJson>();

  async save(projectId: string, pipeline: PipelineJson): Promise<void> {
    // 深拷贝隔离：调用方后续变更 stages 不影响已存快照（快照即投影，应不可变）。
    this.snapshots.set(projectId, structuredClone(pipeline));
  }

  async load(projectId: string): Promise<PipelineJson | undefined> {
    const snapshot = this.snapshots.get(projectId);
    return snapshot === undefined ? undefined : structuredClone(snapshot);
  }

  async list(): Promise<string[]> {
    return [...this.snapshots.keys()];
  }
}
