/**
 * @dlc/identity-connector — 身份连接器数据模型。
 *
 * 连接器只做结构差异检测，不判断业务语义：
 *   确定性变化（换名/成员增减/新部门）→ 自动应用
 *   歧义变化（stable id 消失 + 成员转移）→ 生成变更单转人工
 * 判断依据永远是 stable id，不是名称。
 */

/** 外部组织节点快照（连接器从身份源拉取的规范化结构）。 */
export interface OrgNodeSnapshot {
  /** 外部 stable id，唯一且不可变 */
  sourceRef: string;
  name: string;
  /** 外部父节点 stable id，根节点为空 */
  parentRef?: string;
  /** 该节点的成员（外部身份 id 列表） */
  memberRefs: string[];
}

/** 全量组织快照。 */
export interface OrgSnapshot {
  provider: string;
  capturedAt: string;
  nodes: OrgNodeSnapshot[];
}

/** 差异类型。 */
export type DiffKind =
  | 'rename'          // id 不变，name 变
  | 'member-added'    // 新增成员
  | 'member-removed'  // 移除成员
  | 'node-added'      // 全新节点
  | 'node-removed'    // 节点消失（歧义，需人工确认）
  | 'parent-changed'; // 组织层级变动

export interface DiffItem {
  kind: DiffKind;
  sourceRef: string;
  name?: string;
  /** 成员变动相关 */
  memberRef?: string;
  fromRef?: string;
  toRef?: string;
}

export interface OrgDiff {
  items: DiffItem[];
  /** 消失的节点 stable id 列表 */
  disappearedRefs: string[];
  /** 新增节点 stable id 列表 */
  appearedRefs: string[];
}

/** 确定性操作（可直接应用）。 */
export type DeterministicAction =
  | { type: 'rename-space'; sourceRef: string; name: string }
  | { type: 'add-member'; sourceRef: string; memberRef: string }
  | { type: 'remove-member'; sourceRef: string; memberRef: string }
  | { type: 'create-space'; sourceRef: string; name: string; parentRef?: string }
  | { type: 'link-identity'; provider: string; externalId: string };

/** 歧义变更 → 变更单。 */
export interface ChangeRequestDraft {
  kind: 'merge' | 'split' | 'ambiguous';
  provider: string;
  sourceRef: string;
  disappearedRefs: string[];
  memberMoves: Array<{ memberRef: string; fromRef: string; toRef?: string }>;
  affectedData: Array<{ type: string; id: string; spaceId: string }>;
}

/** 比对与分类结果。 */
export interface SyncPlan {
  deterministic: DeterministicAction[];
  changeRequests: ChangeRequestDraft[];
  diff: OrgDiff;
}

/**
 * 已确认变更单的最小视图（叶子包自带，不 import @dlc/org 以保持零依赖）。
 * 由组合层从 org.changeRequests 映射而来。
 */
export interface ConfirmedChange {
  id: string;
  kind: 'merge' | 'split' | 'ambiguous';
  provider: string;
  disappearedRefs: string[];
  affectedData: Array<{ type: string; id: string; spaceId: string }>;
  resolution: { targetSpaceId: string; operatorId: string; note?: string; decidedAt: string };
  status: 'confirmed';
}

/** 执行端依赖倒置端口：由组合层实现具体的数据迁移与归档。 */
export interface ApplyPorts {
  /** 把一条业务数据的 spaceRef 改到目标 space */
  moveData(type: string, id: string, fromSpaceId: string, toSpaceId: string): Promise<void>;
  /** 归档旧 space（只读保留，不删除） */
  archiveSpace(spaceId: string): Promise<void>;
  /** 把成员关系从旧 space 迁到目标 space（可选：无成员关系则 no-op） */
  moveMembership?(fromSpaceId: string, toSpaceId: string): Promise<void>;
}

export interface ApplyResult {
  changeRequestId: string;
  movedData: number;
  archivedSpaces: number;
  errors: string[];
}
