/**
 * FlowTemplateInterpreter —— F-1000 数据驱动流程引擎的 DAG 解释器（纯函数、确定性）。
 *
 * 两个职责（与 §5.2「依赖边驱动两件事」对应）：
 *  1. buildExecutionPlan —— Kahn 拓扑排序 + 环检测，产出合法执行计划（F-1005 #1/#2）；
 *  2. isStageReady —— 运行时 readiness 门：dependsOn 边是否全部/任一满足
 *     （waitFor:'all'|'any'、optional 上游「已裁决」= produced(done) 或显式 skip 均满足）。
 *
 * 本模块不依赖任何外部服务，全部为纯函数；确定性由「同层候选按模板声明序取首个」保证。
 */
import type { DependsOn, StageNode, StageState, TemplateRef } from '@dlc/contracts';
import { TemplateCycleError, TemplateValidationError } from './errors.js';

/** 执行计划：拓扑序 + 结构信息（入口/出口），引擎按此驱动调度。 */
export interface ExecutionPlan {
  templateRef: TemplateRef;
  /** 拓扑序（Kahn，同层按模板声明序 —— 确定性）。 */
  orderedStageIds: string[];
  /** stageId → StageNode（含 dependsOn/optional/mode）。 */
  nodes: ReadonlyMap<string, StageNode>;
  /** 入边为 0 的起点（入口阶段）。 */
  entryStageIds: string[];
  /** 出边为 0 的终点（出口阶段）。 */
  terminalStageIds: string[];
}

/** readiness 门输入：当前阶段 + 运行时 StageState 快照 + 计划节点。 */
export interface ReadinessGateInput {
  stageId: string;
  states: Readonly<Record<string, StageState>>;
  nodes: ReadonlyMap<string, StageNode>;
}

/** readiness 门裁决结果。 */
export interface ReadinessVerdict {
  ready: boolean;
  /** 未就绪原因清单（供观测/调试/测试断言）。 */
  reasons: string[];
}

/** 模板输入（buildExecutionPlan 只关心 id/version/nodes）。 */
export type TemplateLike = {
  id: string;
  version: string;
  nodes: StageNode[];
};

/** 单条依赖边的满足裁决。 */
interface EdgeVerdict {
  satisfied: boolean;
  reason?: string;
}

/**
 * Kahn 拓扑排序（稳定/确定性）：
 *  - 同层候选按模板声明序取首个，保证相同输入 → 相同输出；
 *  - 剩余节点入度均 > 0 即存在环 → TemplateCycleError（F-1005 #1）；
 *  - dependsOn.nodeId 引用不存在的节点 → TemplateValidationError（F-1005 #2）。
 */
export function buildExecutionPlan(template: TemplateLike): ExecutionPlan {
  const nodeIds = new Set(template.nodes.map((n) => n.stageId));
  if (nodeIds.size !== template.nodes.length) {
    throw new TemplateValidationError('模板存在重复 stageId');
  }

  // 依赖引用合法性（F-1005 #2）：dependsOn.nodeId 必须存在于 nodes。
  for (const node of template.nodes) {
    for (const dep of node.dependsOn ?? []) {
      if (!nodeIds.has(dep.nodeId)) {
        throw new TemplateValidationError(
          `阶段 ${node.stageId} 依赖了不存在的节点 ${dep.nodeId}`,
        );
      }
    }
  }

  // 声明序索引（确定性 tie-break）。
  const declIndex = new Map<string, number>();
  template.nodes.forEach((n, i) => declIndex.set(n.stageId, i));

  const inDegree = new Map<string, number>();
  const successors = new Map<string, string[]>();
  for (const node of template.nodes) {
    inDegree.set(node.stageId, 0);
    successors.set(node.stageId, []);
  }
  for (const node of template.nodes) {
    for (const dep of node.dependsOn ?? []) {
      inDegree.set(node.stageId, (inDegree.get(node.stageId) ?? 0) + 1);
      successors.get(dep.nodeId)?.push(node.stageId);
    }
  }

  const nodes = new Map<string, StageNode>(template.nodes.map((n) => [n.stageId, n]));
  const entryStageIds = [...inDegree.entries()]
    .filter(([, d]) => d === 0)
    .map(([id]) => id)
    .sort((a, b) => (declIndex.get(a) ?? 0) - (declIndex.get(b) ?? 0));
  const terminalStageIds = [...successors.entries()]
    .filter(([, s]) => s.length === 0)
    .map(([id]) => id)
    .sort((a, b) => (declIndex.get(a) ?? 0) - (declIndex.get(b) ?? 0));

  const orderedStageIds: string[] = [];
  const remaining = new Set(nodeIds);
  while (remaining.size > 0) {
    // 同层候选：当前入度为 0 且未消费的节点，按声明序取首个。
    const next = [...remaining]
      .filter((id) => (inDegree.get(id) ?? 0) === 0)
      .sort((a, b) => (declIndex.get(a) ?? 0) - (declIndex.get(b) ?? 0))[0];
    if (next === undefined) {
      // 无零入度候选 → 剩余节点全在环内（含自环）。
      const cycleMembers = [...remaining].sort((a, b) => (declIndex.get(a) ?? 0) - (declIndex.get(b) ?? 0));
      throw new TemplateCycleError(`依赖图存在环，环内节点: ${cycleMembers.join(', ')}`);
    }
    orderedStageIds.push(next);
    remaining.delete(next);
    for (const succ of successors.get(next) ?? []) {
      inDegree.set(succ, (inDegree.get(succ) ?? 0) - 1);
    }
  }

  return { templateRef: { id: template.id, version: template.version }, orderedStageIds, nodes, entryStageIds, terminalStageIds };
}

/**
 * readiness 门（运行时）：
 *  合并规则 = 所有 waitFor:'all'（默认）边必须全部满足，且 waitFor:'any' 边组至少一个满足；
 *  单条边满足（edgeSatisfied）：
 *    - 上游 done                          → 满足（produced，「已裁决」）；
 *    - 上游 skipped 且边 optional:true    → 满足（显式跳过，「已裁决」）；
 *    - 其余（pending/in-progress/needs-review/failed/blocked、非 optional 的 skipped）→ 不满足。
 */
export function isStageReady(input: ReadinessGateInput): ReadinessVerdict {
  const node = input.nodes.get(input.stageId);
  if (node === undefined) {
    throw new TemplateValidationError(`stageId ${input.stageId} 不在执行计划中`);
  }
  const deps = node.dependsOn ?? [];
  if (deps.length === 0) return { ready: true, reasons: [] };

  const reasons: string[] = [];
  const allGroup: DependsOn[] = [];
  const anyGroup: DependsOn[] = [];
  for (const dep of deps) {
    (dep.waitFor === 'any' ? anyGroup : allGroup).push(dep);
  }

  for (const dep of allGroup) {
    const verdict = edgeSatisfied(dep, input.states);
    if (!verdict.satisfied && verdict.reason !== undefined) reasons.push(verdict.reason);
  }
  if (anyGroup.length > 0) {
    const anySatisfied = anyGroup.some((dep) => edgeSatisfied(dep, input.states).satisfied);
    if (!anySatisfied) {
      reasons.push(
        `any 组无满足上游（${anyGroup.map((d) => d.nodeId).join(', ')}）`,
      );
    }
  }

  return { ready: reasons.length === 0, reasons };
}

function edgeSatisfied(dep: DependsOn, states: Readonly<Record<string, StageState>>): EdgeVerdict {
  const upstream = states[dep.nodeId];
  if (upstream === undefined) {
    return { satisfied: false, reason: `上游 ${dep.nodeId} 无运行状态` };
  }
  switch (upstream.status) {
    case 'done':
      return { satisfied: true };
    case 'skipped':
      if (dep.optional === true) {
        return { satisfied: true };
      }
      return {
        satisfied: false,
        reason: `上游 ${dep.nodeId} 已跳过，但依赖边未标记 optional`,
      };
    case 'needs-review':
      return { satisfied: false, reason: `上游 ${dep.nodeId} 待人工裁决（needs-review）` };
    case 'failed':
      return { satisfied: false, reason: `上游 ${dep.nodeId} 失败（failed）` };
    case 'blocked':
      return { satisfied: false, reason: `上游 ${dep.nodeId} 被阻断（blocked）` };
    case 'in-progress':
    case 'pending':
    case 'back-to-spec-pending':
      return { satisfied: false, reason: `上游 ${dep.nodeId} 未完成（${upstream.status}）` };
  }
}

/**
 * FlowTemplateInterpreter 组件门面（纯逻辑，无状态）。
 * 引擎只经此类访问解释器能力；纯函数同样单独导出，便于直接单测。
 */
export class FlowTemplateInterpreter {
  buildPlan(template: TemplateLike): ExecutionPlan {
    return buildExecutionPlan(template);
  }

  isReady(input: ReadinessGateInput): ReadinessVerdict {
    return isStageReady(input);
  }
}
