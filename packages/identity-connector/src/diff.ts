/**
 * @dlc/identity-connector — 组织快照差异计算与变更分类（纯函数）。
 *
 * 核心原则（设计文档 §10.1）：
 *   - 判断依据是 stable id，不是名称。同名不等于同一节点。
 *   - 连接器不区分"合并/拆分"语义，只检测结构变化。
 *   - 真正需要人确认的只有一个问题：消失 space 下的数据归到哪个 space。
 */

import type {
  ChangeRequestDraft,
  DeterministicAction,
  DiffItem,
  OrgDiff,
  OrgNodeSnapshot,
  OrgSnapshot,
  SyncPlan,
} from './types.js';

/** 比对两版快照，得到结构差异。 */
export function diffSnapshots(before: OrgSnapshot, after: OrgSnapshot): OrgDiff {
  const beforeMap = new Map(before.nodes.map((n) => [n.sourceRef, n]));
  const afterMap = new Map(after.nodes.map((n) => [n.sourceRef, n]));
  const items: DiffItem[] = [];
  const disappearedRefs: string[] = [];
  const appearedRefs: string[] = [];

  // 新增节点：与消失节点对称，也要为其成员生成 member-added，
  // 否则首次同步时新部门的成员不会被写入 membership（applyAction 只认 member-added）。
  for (const [ref, node] of afterMap) {
    if (!beforeMap.has(ref)) {
      appearedRefs.push(ref);
      items.push({ kind: 'node-added', sourceRef: ref, name: node.name });
      for (const m of node.memberRefs) {
        items.push({ kind: 'member-added', sourceRef: ref, memberRef: m });
      }
    }
  }

  // 消失节点：整节点消失时不再逐成员比对，但必须保留原成员去向，
  // 否则 classifyDiff 无法推断成员流向（合并/拆分分类会退化为 ambiguous）。
  for (const [ref, node] of beforeMap) {
    if (!afterMap.has(ref)) {
      disappearedRefs.push(ref);
      items.push({ kind: 'node-removed', sourceRef: ref, name: node.name });
      for (const m of node.memberRefs) {
        items.push({ kind: 'member-removed', sourceRef: ref, memberRef: m });
      }
    }
  }

  // 共同节点：改名、成员增减、父节点变化
  for (const [ref, oldNode] of beforeMap) {
    const newNode = afterMap.get(ref);
    if (newNode === undefined) continue;

    if (oldNode.name !== newNode.name) {
      items.push({ kind: 'rename', sourceRef: ref, name: newNode.name });
    }
    if (oldNode.parentRef !== newNode.parentRef) {
      items.push({ kind: 'parent-changed', sourceRef: ref, fromRef: oldNode.parentRef, toRef: newNode.parentRef });
    }
    const oldMembers = new Set(oldNode.memberRefs);
    const newMembers = new Set(newNode.memberRefs);
    for (const m of newMembers) {
      if (!oldMembers.has(m)) items.push({ kind: 'member-added', sourceRef: ref, memberRef: m });
    }
    for (const m of oldMembers) {
      if (!newMembers.has(m)) items.push({ kind: 'member-removed', sourceRef: ref, memberRef: m });
    }
  }

  return { items, disappearedRefs, appearedRefs };
}

/**
 * 把差异分类为确定性操作与歧义变更单。
 * @param affectedDataBySpace 消失 space 下受影响的数据（由业务侧提供，连接器不查业务库）
 */
export function classifyDiff(
  diff: OrgDiff,
  snapshot: OrgSnapshot,
  affectedDataBySpace: Record<string, Array<{ type: string; id: string; spaceId: string }>> = {},
): SyncPlan {
  const deterministic: DeterministicAction[] = [];
  const changeRequests: ChangeRequestDraft[] = [];

  for (const item of diff.items) {
    switch (item.kind) {
      case 'rename':
        deterministic.push({ type: 'rename-space', sourceRef: item.sourceRef, name: item.name ?? '' });
        break;
      case 'member-added':
        deterministic.push({ type: 'add-member', sourceRef: item.sourceRef, memberRef: item.memberRef ?? '' });
        break;
      case 'member-removed':
        deterministic.push({ type: 'remove-member', sourceRef: item.sourceRef, memberRef: item.memberRef ?? '' });
        break;
      case 'node-added':
        deterministic.push({ type: 'create-space', sourceRef: item.sourceRef, name: item.name ?? '' });
        break;
      case 'node-removed':
        break; // 歧义，在下面统一处理
      case 'parent-changed':
        break; // 组织层级变化不影响权限（space 与组织树运行期无关），仅记录
    }
  }

  // 歧义：有节点消失 → 生成变更单
  if (diff.disappearedRefs.length > 0) {
    // 收集成员去向：消失节点原成员现在在哪些节点
    const memberMoves: Array<{ memberRef: string; fromRef: string; toRef?: string }> = [];
    const newNodeByMember = new Map<string, string>();
    for (const node of snapshot.nodes) {
      for (const m of node.memberRefs) newNodeByMember.set(m, node.sourceRef);
    }
    // 从 before 快照拿消失节点的原成员（item.name 里没带，调用方可从 diff 的 member-removed 推）
    const removedBySpace = new Map<string, string[]>();
    for (const it of diff.items) {
      if (it.kind === 'member-removed' && diff.disappearedRefs.includes(it.sourceRef)) {
        const arr = removedBySpace.get(it.sourceRef) ?? [];
        arr.push(it.memberRef ?? '');
        removedBySpace.set(it.sourceRef, arr);
      }
    }
    for (const [fromRef, members] of removedBySpace) {
      for (const m of members) {
        memberMoves.push({ memberRef: m, fromRef, toRef: newNodeByMember.get(m) });
      }
    }

    // 分类：成员集中到一个新节点 = merge 倾向；分散到多个 = split 倾向；否则 ambiguous
    const destinations = new Set(memberMoves.map((m) => m.toRef).filter((x): x is string => x !== undefined));
    let kind: ChangeRequestDraft['kind'] = 'ambiguous';
    if (destinations.size === 1 && diff.appearedRefs.length > 0) kind = 'merge';
    else if (destinations.size > 1) kind = 'split';

    // 受影响数据：只取消失节点下的数据（业务侧提供）
    const affectedData: ChangeRequestDraft['affectedData'] = [];
    for (const ref of diff.disappearedRefs) {
      affectedData.push(...(affectedDataBySpace[ref] ?? []));
    }

    changeRequests.push({
      kind,
      provider: snapshot.provider,
      sourceRef: diff.disappearedRefs[0] ?? '',
      disappearedRefs: diff.disappearedRefs,
      memberMoves,
      affectedData,
    });
  }

  return { deterministic, changeRequests, diff };
}

/** 便捷入口：一次完成比对与分类。 */
export function planSync(
  before: OrgSnapshot,
  after: OrgSnapshot,
  affectedDataBySpace?: Record<string, Array<{ type: string; id: string; spaceId: string }>>,
): SyncPlan {
  return classifyDiff(diffSnapshots(before, after), after, affectedDataBySpace);
}

/** identity_link 幂等合并：按 (provider, externalId) 去重。 */
export function mergeIdentityLinks<T extends { provider: string; externalId: string }>(
  existing: T[],
  incoming: T[],
): T[] {
  const map = new Map(existing.map((x) => [`${x.provider}:${x.externalId}`, x]));
  for (const item of incoming) map.set(`${item.provider}:${item.externalId}`, item);
  return [...map.values()];
}
