/**
 * M-ORC-05 — F-1005 流程模板校验（校验不过不允许发布 active，§5.5）。
 *
 * 校验项：
 *   1. 无环（Kahn 拓扑排序；自环单独报错）
 *   2. 依赖合法（引用存在）：dependsOn.nodeId 必须存在于 nodes
 *   3. 依赖合法（输入满足性）：声明的依赖产物类型 ⊆ 上游产物类型（或 dep.optional=true 以"已裁决"满足）；
 *      必选依赖的上游不得静态跳过（mode=skip）
 *   4. 阶段齐备：唯一起点（无入边）、≥1 终点（无出边）、必做阶段（阶段库 mandatory）不得缺失 /
 *      不得 optional=true / 不得 mode=skip；节点配置齐备（产物/门禁/提示词引用可解析）
 *   5. 连通性：全部节点从唯一起点可达（BFS）
 */
import type { FlowTemplate, StageNode } from '@dlc/contracts';
import { STAGE_LIBRARY, STAGE_LIBRARY_IDS } from './stage-library.js';

export interface ValidateOptions {
  /** 模板未声明产物类型时是否用阶段库默认（默认 true） */
  useLibraryDefaults?: boolean;
}

export interface FlowValidationResult {
  valid: boolean;
  /** 结构化错误清单（哪条边/哪个节点不合法，F-1005） */
  errors: string[];
}

/** 节点声明的产物类型（config.artifactTypes 就近覆盖阶段库默认） */
function nodeProduces(node: StageNode, useLib: boolean): string[] {
  if (node.config?.artifactTypes !== undefined) return node.config.artifactTypes;
  if (useLib) return STAGE_LIBRARY[node.libraryRef]?.artifactTypes ?? [];
  return [];
}

export function validateFlowTemplate(
  template: FlowTemplate,
  options: ValidateOptions = {},
): FlowValidationResult {
  const useLib = options.useLibraryDefaults ?? true;
  const errors: string[] = [];
  const nodes = template.nodes;
  const byId = new Map<string, StageNode>();

  // ---- 基础：stageId 唯一 + 库内阶段引用 ----
  for (const n of nodes) {
    if (byId.has(n.stageId)) {
      errors.push(`节点 stageId 重复：${n.stageId}`);
    }
    byId.set(n.stageId, n);
    if (STAGE_LIBRARY[n.libraryRef] === undefined) {
      errors.push(`节点 ${n.stageId} 引用了阶段库之外的阶段 ${String(n.libraryRef)}（F-1000a：仅允许预置 9 阶段）`);
    }
  }

  // ---- 2. 依赖合法（引用存在）----
  for (const n of nodes) {
    for (const d of n.dependsOn ?? []) {
      if (!byId.has(d.nodeId)) {
        errors.push(`节点 ${n.stageId} 依赖了不存在的节点 ${d.nodeId}`);
      }
    }
  }

  // ---- 1. 无环（Kahn，只统计引用存在的边）+ 起点/终点计算 ----
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>(); // 上游 stageId → 下游 stageId 列表
  for (const n of nodes) inDegree.set(n.stageId, 0);
  for (const n of nodes) {
    for (const d of n.dependsOn ?? []) {
      if (!byId.has(d.nodeId)) continue;
      if (d.nodeId === n.stageId) {
        errors.push(`节点 ${n.stageId} 存在自环依赖`);
        continue;
      }
      inDegree.set(n.stageId, (inDegree.get(n.stageId) ?? 0) + 1);
      const list = dependents.get(d.nodeId) ?? [];
      list.push(n.stageId);
      dependents.set(d.nodeId, list);
    }
  }

  const starts = nodes.filter((n) => (inDegree.get(n.stageId) ?? 0) === 0);
  const ends = nodes.filter((n) => (dependents.get(n.stageId)?.length ?? 0) === 0);

  // 拓扑排序（Kahn，用副本避免污染 starts 计算）
  const queue: string[] = starts.map((s) => s.stageId);
  const work = new Map(inDegree);
  const order: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift() as string;
    order.push(id);
    for (const dep of dependents.get(id) ?? []) {
      const deg = (work.get(dep) ?? 1) - 1;
      work.set(dep, deg);
      if (deg === 0) queue.push(dep);
    }
  }
  if (order.length < nodes.length) {
    const cyclic = nodes.map((n) => n.stageId).filter((id) => !order.includes(id));
    errors.push(`检测到依赖环，涉及节点：${cyclic.join(', ')}`);
  }

  // ---- 3. 依赖合法（输入满足性）----
  for (const n of nodes) {
    for (const d of n.dependsOn ?? []) {
      if (!byId.has(d.nodeId)) continue;
      if (d.optional === true) continue; // optional 依赖以"已裁决"满足（produced 或显式跳过）
      const upstream = byId.get(d.nodeId) as StageNode;
      if (upstream.mode === 'skip') {
        errors.push(`节点 ${n.stageId} 依赖的上游 ${d.nodeId} 已静态跳过（mode=skip），无法满足输入`);
        continue;
      }
      if (d.artifactTypes !== undefined && d.artifactTypes.length > 0) {
        const upstreamTypes = nodeProduces(upstream, useLib);
        const missing = d.artifactTypes.filter((t) => !upstreamTypes.includes(t));
        if (missing.length > 0) {
          errors.push(
            `节点 ${n.stageId} 声明的依赖产物类型 [${missing.join(', ')}] 不在上游 ${d.nodeId} 的产物类型 [${upstreamTypes.join(', ')}] 中`,
          );
        }
      }
    }
  }

  // ---- 4. 阶段齐备 ----
  if (starts.length === 0) {
    errors.push('流程模板没有起点（无入边节点）');
  } else if (starts.length > 1) {
    errors.push(`流程模板存在多个起点：${starts.map((s) => s.stageId).join(', ')}（要求唯一起点）`);
  }
  if (ends.length === 0) {
    errors.push('流程模板没有终点（无出边节点）');
  }
  for (const libRef of STAGE_LIBRARY_IDS) {
    const def = STAGE_LIBRARY[libRef];
    if (!def.mandatory) continue;
    const found = nodes.find((n) => n.libraryRef === libRef);
    if (found === undefined) {
      errors.push(`必做阶段 ${libRef}（${def.name}）缺失`);
    } else {
      if (found.optional === true) {
        errors.push(`必做阶段 ${libRef} 不得标记为 optional=true`);
      }
      if (found.mode === 'skip') {
        errors.push(`必做阶段 ${libRef} 不得静态跳过（mode=skip）`);
      }
    }
  }

  // 各节点配置齐备（产物类型已声明、门禁/提示词引用可解析）
  for (const n of nodes) {
    if (n.config?.artifactTypes !== undefined && n.config.artifactTypes.length === 0) {
      errors.push(`节点 ${n.stageId} 的产物类型声明为空数组`);
    }
    const gates = n.config?.gates;
    if (gates !== undefined) {
      if (gates.l1?.schema !== undefined && gates.l1.schema.trim() === '') {
        errors.push(`节点 ${n.stageId} 的 L1 schema 引用为空`);
      }
      if (gates.l2?.rules !== undefined && gates.l2.rules.some((r) => r.trim() === '')) {
        errors.push(`节点 ${n.stageId} 的 L2 规则包含空字符串`);
      }
      if (gates.l3 !== undefined) {
        if (gates.l3.evaluatorRef.trim() === '') {
          errors.push(`节点 ${n.stageId} 的 L3 evaluatorRef 为空`);
        }
        if (gates.l3.mode !== 'shadow' && gates.l3.mode !== 'block') {
          errors.push(`节点 ${n.stageId} 的 L3 mode 非法：${String(gates.l3.mode)}`);
        }
      }
    }
    if (n.config?.promptRef !== undefined && n.config.promptRef.trim() === '') {
      errors.push(`节点 ${n.stageId} 的 promptRef 为空`);
    }
  }

  // ---- 5. 连通性（从唯一起点 BFS 下游）----
  if (starts.length === 1) {
    const start = starts[0] as StageNode;
    const reachable = new Set<string>();
    const stack: string[] = [start.stageId];
    while (stack.length > 0) {
      const id = stack.pop() as string;
      if (reachable.has(id)) continue;
      reachable.add(id);
      for (const dep of dependents.get(id) ?? []) stack.push(dep);
    }
    for (const n of nodes) {
      if (!reachable.has(n.stageId)) {
        errors.push(`节点 ${n.stageId} 不可达（从起点 ${start.stageId} 无法连通）`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}
