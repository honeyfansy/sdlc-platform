/**
 * workflow-logic.ts —— Temporal Workflow 内可安全 import 的**纯逻辑**（无 I/O、确定性）。
 *
 * 定位（ADR-001 / 接缝设计 v0.3 §四）：
 *  - Temporal Workflow = 流程（DAG 解释执行）。workflow 文件受 **V8 sandbox** 约束：
 *    禁止 I/O、随机、真实时钟；只允许纯类型 + 纯函数。
 *  - 本文件只 import `@dlc/contracts` 的**类型**（`import type`，构建期被 swc 擦除，
 *    不会进入 workflow bundle 运行时），逻辑全部内联 —— 因此 sandbox 安全。
 *  - **刻意不 import @dlc/orc-flow**：flow-engine.ts 有 I/O 依赖，sandbox 红线（REPORT.md 记录）。
 *    本文件内联了状态机转移 / Kahn 拓扑 / readiness 门的**最小纯函数子集**，语义与
 *    orc-flow（StageStateMachine / FlowTemplateInterpreter）逐一对齐，保证双实现一致。
 *
 * 确定性红线：
 *  - 时间只用 `workflowNow()`（= `new Date().toISOString()`；Temporal sandbox 里 `Date`
 *    被替换为 workflow 时钟，replay 恒定）。
 *  - 所有函数为纯函数式：入参当前 StageState / StageResult，返回下一 StageState，
 *    不做任何外部副作用 —— 状态写者仍是 workflow（唯一写者，AT-3）。
 */
import type {
  ArtifactRef,
  DependsOn,
  HumanGateConfig,
  HumanGateDecision,
  PipelineJson,
  StageNode,
  StageResult,
  StageState,
  TemplateRef,
} from '@dlc/contracts';

// ===========================================================================
// 常量 / 工具
// ===========================================================================

/** 终态（workflow 视角）：done/skipped/blocked/failed。needs-review/in-progress/pending 均为非终态。 */
const TERMINAL_STATUSES: ReadonlySet<StageState['status']> = new Set([
  'done',
  'skipped',
  'blocked',
  'failed',
]);

/** workflow 时钟（sandbox 内确定性；replay 恒定）。 */
export function workflowNow(): string {
  return new Date().toISOString();
}

/**
 * 版本递增（v1 → v2；v3.2 → v3.3；无数字后缀 → 追加 .1）。
 * 语义同 orc-flow/src/state-machine.ts 的 bumpVersion：「重执行，版本递增」——
 * 打回后产物版本号递增，表示上轮输出被作废/待覆盖。
 */
export function bumpVersion(version: string): string {
  const parts = version.split(/(\d+)/);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i];
    if (part !== undefined && /^\d+$/.test(part)) {
      parts[i] = String(Number(part) + 1);
      return parts.join('');
    }
  }
  return `${version}.1`;
}

// ===========================================================================
// F-1000 DAG 解释：Kahn 拓扑排序 + 环检测（同层按模板声明序，确定性）
// ===========================================================================

/**
 * Kahn 拓扑排序（稳定/确定性）：
 *  - 同层候选按模板声明序取首个，保证相同输入 → 相同输出；
 *  - 剩余节点入度均 > 0 即存在环 → throw（F-1005 #1）；
 *  - dependsOn.nodeId 引用不存在节点 / 重复 stageId → throw（F-1005 #2）。
 * 语义对齐 orc-flow/src/template-interpreter.ts 的 buildExecutionPlan。
 */
export function topoOrder(nodes: readonly StageNode[]): string[] {
  const nodeIds = new Set(nodes.map((n) => n.stageId));
  if (nodeIds.size !== nodes.length) {
    throw new Error('模板存在重复 stageId');
  }
  for (const node of nodes) {
    for (const dep of node.dependsOn ?? []) {
      if (!nodeIds.has(dep.nodeId)) {
        throw new Error(`阶段 ${node.stageId} 依赖了不存在的节点 ${dep.nodeId}`);
      }
    }
  }

  const declIndex = new Map<string, number>();
  nodes.forEach((n, i) => declIndex.set(n.stageId, i));

  const inDegree = new Map<string, number>();
  const successors = new Map<string, string[]>();
  for (const node of nodes) {
    inDegree.set(node.stageId, 0);
    successors.set(node.stageId, []);
  }
  for (const node of nodes) {
    for (const dep of node.dependsOn ?? []) {
      inDegree.set(node.stageId, (inDegree.get(node.stageId) ?? 0) + 1);
      successors.get(dep.nodeId)?.push(node.stageId);
    }
  }

  const ordered: string[] = [];
  const remaining = new Set(nodeIds);
  while (remaining.size > 0) {
    const next = [...remaining]
      .filter((id) => (inDegree.get(id) ?? 0) === 0)
      .sort((a, b) => (declIndex.get(a) ?? 0) - (declIndex.get(b) ?? 0))[0];
    if (next === undefined) {
      const cycleMembers = [...remaining].sort(
        (a, b) => (declIndex.get(a) ?? 0) - (declIndex.get(b) ?? 0),
      );
      throw new Error(`依赖图存在环，环内节点: ${cycleMembers.join(', ')}`);
    }
    ordered.push(next);
    remaining.delete(next);
    for (const succ of successors.get(next) ?? []) {
      inDegree.set(succ, (inDegree.get(succ) ?? 0) - 1);
    }
  }
  return ordered;
}

// ===========================================================================
// 运行时 readiness 门（dependsOn waitFor all/any + optional 已裁决）
// ===========================================================================

export interface ReadinessVerdict {
  ready: boolean;
  /** 未就绪原因清单（供观测/调试/测试断言）。 */
  reasons: string[];
}

interface EdgeVerdict {
  satisfied: boolean;
  reason?: string;
}

/**
 * readiness 门（运行时，语义对齐 orc-flow isStageReady）：
 *  - 合并规则 = 所有 waitFor:'all'（默认）边必须全部满足，且 waitFor:'any' 边组至少一个满足；
 *  - 单条边满足：上游 done → 满足（produced，「已裁决」）；上游 skipped 且边 optional:true → 满足；
 *    其余（pending/in-progress/needs-review/failed/blocked、非 optional 的 skipped）→ 不满足。
 */
export function isReady(
  stageId: string,
  states: Readonly<Record<string, StageState>>,
  nodes: ReadonlyMap<string, StageNode>,
): ReadinessVerdict {
  const node = nodes.get(stageId);
  if (node === undefined) {
    throw new Error(`stageId ${stageId} 不在执行计划中`);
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
    const verdict = edgeSatisfied(dep, states);
    if (!verdict.satisfied && verdict.reason !== undefined) reasons.push(verdict.reason);
  }
  if (anyGroup.length > 0) {
    const anySatisfied = anyGroup.some((dep) => edgeSatisfied(dep, states).satisfied);
    if (!anySatisfied) {
      reasons.push(`any 组无满足上游（${anyGroup.map((d) => d.nodeId).join(', ')}）`);
    }
  }
  return { ready: reasons.length === 0, reasons };
}

function edgeSatisfied(
  dep: DependsOn,
  states: Readonly<Record<string, StageState>>,
): EdgeVerdict {
  const upstream = states[dep.nodeId];
  if (upstream === undefined) {
    return { satisfied: false, reason: `上游 ${dep.nodeId} 无运行状态` };
  }
  switch (upstream.status) {
    case 'done':
      return { satisfied: true };
    case 'skipped':
      if (dep.optional === true) return { satisfied: true };
      return { satisfied: false, reason: `上游 ${dep.nodeId} 已跳过，但依赖边未标记 optional` };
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

// ===========================================================================
// 状态转移（纯函数；workflow = 唯一写者，AT-3）
// 语义对齐 orc-flow/src/state-machine.ts 的 StageStateMachine
// ===========================================================================

/** 初始状态：mode:skip 直接落 skipped 终态（可选阶段机制 §5.6），否则 pending。 */
export function createInitialState(node: StageNode, now: string): StageState {
  if (node.mode === 'skip') {
    return { status: 'skipped', mode: 'skip', artifacts: [], updatedAt: now };
  }
  return {
    status: 'pending',
    mode: node.mode ?? 'ai',
    artifacts: [],
    updatedAt: now,
  };
}

/** pending → in-progress（开始执行）。 */
export function startState(state: StageState, now: string): StageState {
  if (state.status !== 'pending') {
    throw new Error(`非法转移 start: 仅允许从 pending 转移，当前 ${state.status}`);
  }
  return { ...state, status: 'in-progress', updatedAt: now };
}

/**
 * 门控调度判定（阶段 2）：manual 阶段在 gateManualStages 开启时不自动 advance，
 * 停在 pending 等「上传文档 + transitionStage 手动流转」（语义对齐 orc-flow advance 的
 * `gateManualStages && node.mode === 'manual'` 跳过分支）。
 */
export function isManualStage(node: StageNode | undefined): boolean {
  return node?.mode === 'manual';
}

/**
 * B2：transitionStage 前置校验失败落态（manual 阶段 prev hook 自检不通过）：
 * pending → blocked（failure.code=HOOK_PRE_BLOCKED，retryable=true），**不流转**。
 * 语义对齐 orc-flow transitionStage 的 `machine.block(running, {code:'HOOK_PRE_BLOCKED',...})`。
 * 注：prev hook 实际执行在 activity/客户端侧（workflow sandbox 禁 I/O，不能调 hookRuntime），
 * 本函数只收判定结果（prevCheckResult.violations）落态。
 */
export function prevCheckBlockedState(
  state: StageState,
  violations: readonly string[],
  now: string,
): StageState {
  return {
    ...state,
    status: 'blocked',
    failure: {
      code: 'HOOK_PRE_BLOCKED',
      reason: violations.join('; '),
      retryable: true,
      occurredAt: now,
      attempts: 1,
    },
    updatedAt: now,
  };
}

/**
 * 手动流转落态（transitionStage Signal）：in-progress → done。
 * manual 阶段的产物是人上传的文档（非 AI 生成），artifacts 置空；清 prevStatus（终态）。
 * 语义对齐 orc-flow transitionStage 的 `machine.complete({ ...running, artifacts: [] }, now)`。
 */
export function completeManualState(state: StageState, now: string): StageState {
  if (state.status !== 'in-progress') {
    throw new Error(`非法转移 completeManual: 仅允许从 in-progress 转移，当前 ${state.status}`);
  }
  return { ...state, status: 'done', prevStatus: undefined, artifacts: [], updatedAt: now };
}

/**
 * 人工 Gate 三档判定（内联纯函数，语义逐一对齐 @dlc/contracts shouldRequestHumanGate）。
 * sandbox 红线：workflow 文件只 import `@dlc/contracts` 类型（import type），故判定逻辑内联。
 *
 * 三档（契约#4 HumanGateConfig.tier，WBS 4.3）：
 *   - boundary（默认）→ enabled 即强制人工；
 *   - conditional → 高危出口（blocking 或 test-case-review 节点）才拦；
 *   - auto → 仅 10% 抽检兜底（确定性 traceId 采样）。
 * 工具 NEEDS_REVIEW 任何档都拦（工具主动上报优先）。
 */
export function shouldHumanGate(
  resultStatus: StageResult['status'],
  humanGate: HumanGateConfig | undefined,
  stageId: string,
  traceId: string,
): boolean {
  if (resultStatus === 'NEEDS_REVIEW') return true;
  if (humanGate?.enabled !== true) return false;
  switch (humanGate.tier ?? 'boundary') {
    case 'auto':
      return sample10pct(traceId);
    case 'conditional':
      return humanGate.blocking === true || stageId === 'test-case-review';
    case 'boundary':
    default:
      return true;
  }
}

/** auto 档 10% 抽检确定性采样（FNV-1a 取模，同一种子恒定；与 contracts sampleHumanGate 对齐）。 */
function sample10pct(seed: string): boolean {
  let h = 2166136261 >>> 0; // FNV-1a offset basis
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return (h % 1000) / 1000 < 0.1;
}

/**
 * 执行结果落态（纯函数）：FAILED→failed / GATE_BLOCKED(或 gateReport.block)→blocked /
 * needsHuman（shouldHumanGate 判定）→needs-review（记录 prevStatus='in-progress'）/ SUCCESS→done。
 * GATE_BLOCKED 与 FAILED 严格分离（QC-05），均不触发自动重试。
 */
export function nextStatus(
  state: StageState,
  result: StageResult,
  needsHuman: boolean,
): StageState {
  const now = workflowNow();
  const gateReport = result.gateReport;

  // 1) 执行失败（与门禁拦截严格分离 QC-05）。
  if (result.status === 'FAILED') {
    return {
      ...state,
      status: 'failed',
      gateReport,
      failure: toFailure(result, gateReport, 'EXEC_FAILED'),
      updatedAt: now,
    };
  }

  // 2) 门禁拦截（GATE_BLOCKED 业务状态 或 GateReport.decision==='block' 双保险）。
  if (result.status === 'GATE_BLOCKED' || gateReport?.decision === 'block') {
    return {
      ...state,
      status: 'blocked',
      gateReport,
      failure: toFailure(result, gateReport, 'GATE_BLOCKED'),
      updatedAt: now,
    };
  }

  // 3) 人工把关：shouldHumanGate 三档判定通过 → 挂起等 submitDecision Signal。
  if (needsHuman) {
    return {
      ...state,
      status: 'needs-review',
      prevStatus: 'in-progress',
      gateReport,
      updatedAt: now,
    };
  }

  // 4) 成功 → done（清 prevStatus）。
  return { ...state, status: 'done', prevStatus: undefined, gateReport, updatedAt: now };
}

/**
 * 人工决策落态（纯函数）：approve → done（恢复 prevStatus 的完成态）；
 * reject / request-changes → 打回循环 in-progress（attempts+1、保留最近 failure、产物版本递增）。
 */
export function applyDecision(state: StageState, decision: HumanGateDecision): StageState {
  const now = workflowNow();
  if (state.status !== 'needs-review') {
    throw new Error(
      `非法转移 applyDecision: 仅允许对 needs-review 阶段裁决，当前 ${state.status}`,
    );
  }
  if (decision.decision === 'approve') {
    return { ...state, status: 'done', prevStatus: undefined, updatedAt: now };
  }
  // reject / request-changes：打回循环
  return returnToWork(state, decision, now);
}

/**
 * 显式重试落态（retry-stage Signal）：failed | blocked → in-progress（attempts+1）。
 */
export function retryState(state: StageState, reason: string | undefined): StageState {
  if (state.status !== 'failed' && state.status !== 'blocked') {
    throw new Error(
      `非法转移 retry: 仅允许从 failed/blocked 重试，当前 ${state.status}`,
    );
  }
  return returnToWork(
    state,
    { decision: 'request-changes', reviewer: 'retry-stage', timestamp: workflowNow() },
    workflowNow(),
    {
      code: state.failure?.code ?? 'RETRY',
      reason: reason ?? state.failure?.reason ?? '显式重试',
    },
  );
}

/**
 * 递归解包 Error cause 链，拼出完整失败原因（外层 → 内层，message 去重）。
 *
 * 背景（底层错误透传）：Temporal 把 activity 抛的原生错误包装成 ``ActivityFailure``，
 * 其 message 只是笼统的「Activity task failed」；真正原因在 ``error.cause``，且 cause
 * 可嵌套多层（如 ActivityFailure → Error('fetch failed') → undici HeadersTimeoutError）。
 * 只取外层 message 会把「Headers Timeout Error / fetch failed」等具体信息丢掉——
 * 本函数沿 cause 逐层展开，把每层非空、不重复的 message 用 ` → ` 拼出可读原因；
 * 无任何 Error 层可提取时兜底 ``String(err)``（保留非 Error 抛出的原始形态）。
 */
export function errDetail(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  while (cur instanceof Error) {
    const m = cur.message?.trim();
    if (m && !parts.includes(m)) parts.push(m);
    cur = (cur as { cause?: unknown }).cause;
  }
  if (parts.length === 0) return String(err);
  return parts.join(' → ');
}

/** Activity 抛异常落态（工具侧瞬态故障）：in-progress → failed，不自动重试。
 *  reason 经 errDetail 解包 cause 链，透出具体失败原因（如 undici HeadersTimeoutError），
 *  而非 Temporal 包装后的笼统「Activity task failed」。 */
export function failState(state: StageState, error: unknown): StageState {
  return {
    ...state,
    status: 'failed',
    failure: { code: 'ACTIVITY_ERROR', reason: errDetail(error), retryable: true, attempts: 1 },
    updatedAt: workflowNow(),
  };
}

/**
 * ADR-015 P0：阶段被取消（人止损 / 预算熔断 / 缩容中断）落态。
 *
 * 为什么复用 `failed` 而不是新增 `canceled` 状态：状态机、`isStageTerminal`、`edgeSatisfied`、
 * attempt 枚举、前端分支全部不用改，`retryStage`（只认 failed/blocked）天然就能重做。
 * 区分靠 `failure.code` + `canceledBy`：统计失败率时按 code 排除，不必改状态枚举。
 *
 * `retryable: true`：取消是「这一轮不要了」，不是「这个阶段不可做了」，重做是正常诉求。
 */
export type CancelActor = 'user' | 'budget' | 'scale_in';

const CANCEL_CODE_BY_ACTOR: Record<CancelActor, string> = {
  user: 'USER_CANCELED',
  budget: 'BUDGET_EXCEEDED',
  scale_in: 'SCALE_IN_INTERRUPTED',
};

const CANCEL_REASON_BY_ACTOR: Record<CancelActor, string> = {
  user: '人工取消该阶段，本轮结果作废',
  budget: '预算超限熔断，本轮结果作废',
  scale_in: '编排侧缩容中断，本轮结果作废（等待 Temporal 重试重跑）',
};

export function canceledState(
  state: StageState,
  req: { by: CancelActor; reason?: string },
  now: string,
): StageState {
  return {
    ...state,
    status: 'failed',
    failure: {
      code: CANCEL_CODE_BY_ACTOR[req.by],
      reason: req.reason?.trim() || CANCEL_REASON_BY_ACTOR[req.by],
      retryable: true,
      occurredAt: now,
      canceledBy: req.by,
    },
    updatedAt: now,
  };
}

/**
 * ADR-015 P0：整条 pipeline 被放弃时，未开始阶段的落态。
 *
 * `retryable: false` 是刻意的：`PIPELINE_ABORTED` 表示「这条需求不做了」，不该被自动回流
 * （shouldAutoRework 会看 retryable）或误当成一次可修复的失败。
 */
export function abortedState(
  state: StageState,
  by: 'user' | 'budget',
  now: string,
): StageState {
  return {
    ...state,
    status: 'failed',
    failure: {
      code: 'PIPELINE_ABORTED',
      reason: by === 'user' ? '整条 pipeline 已被人工放弃，本阶段未执行' : '整条 pipeline 因预算耗尽放弃，本阶段未执行',
      retryable: false,
      occurredAt: now,
      canceledBy: by,
    },
    updatedAt: now,
  };
}

/**
 * 小循环自动回流判定（#2，纯函数）：失败可重试 + 节点配置 rejectToStepKey + autoRework 开启
 * + 未超回退上限 → true（workflow 据此 rollbackTo(rejectToStepKey) 自动回退重跑）。
 * 语义对齐 orc-flow maybeAutoRework 的触发条件：
 *  - autoRework 开启（默认 false = 保持人工 submitDecision 打回，向后兼容）；
 *  - 阶段为 failed/blocked（GATE_BLOCKED/FAILED 落态；不涉及 needs-review）；
 *  - failure.retryable !== false（不可重试失败走 back-to-spec 人工拍板，不自动回流）；
 *  - 节点配置了 rejectToStepKey 且非当前阶段自身（回退点如 cr/test → dev）；
 *  - 回退次数（rollbackCount）未超过 maxRollbacks（防死循环；超限挂起人工，不再自动回退）。
 */
export function shouldAutoRework(
  stageId: string,
  state: StageState,
  node: StageNode | undefined,
  autoRework: boolean,
  rollbackCount: number,
  maxRollbacks: number,
): boolean {
  if (!autoRework) return false;
  if (state.status !== 'failed' && state.status !== 'blocked') return false;
  if (state.failure?.retryable === false) return false;
  const target = node?.rejectToStepKey;
  if (target === undefined || target === stageId) return false;
  return rollbackCount <= maxRollbacks;
}

// ===========================================================================
// E1/E2：CR 打回单独上限 + 打回次数按阶段（模板）可配置（对齐 orc-flow）
// ===========================================================================

/** E2：单阶段打回/回退上限覆盖（结构对齐 orc-config StageReworkLimits；字段缺省 = 引擎全局默认）。 */
export interface StageReworkLimits {
  maxRollbacks?: number;
  maxCrRejects?: number;
}

/** E2：按阶段（模板）配置的打回/回退上限映射（workflow 输入纯数据；resolveReworkLimits 注入函数的 sandbox 等价）。 */
export type ReworkLimitsByStage = Readonly<Record<string, StageReworkLimits>>;

/**
 * E1：CR 阶段判定 —— stageId 含 'code-review' 或节点类型 libraryRef='code-review'
 * （'code-review' 已正式纳入契约 StageNode.libraryRef 联合，语义对齐 orc-flow isCrStage）。
 * 用于 CR 打回单独计数（maxCrRejects，独立于回退开发次数 maxRollbacks）。
 */
export function isCrStage(node: StageNode | undefined): boolean {
  if (node === undefined) return false;
  return node.libraryRef === 'code-review' || node.stageId.includes('code-review');
}

/**
 * E1：CR 打回下一计数判定（纯函数）——当前计数 +1，并判定是否超 maxCrRejects 上限。
 * 语义对齐 orc-flow「crCount = (crRejectCounts.get(stageId) ?? 0) + 1; crCount > maxCrRejects」。
 */
export function nextCrRejectCount(
  current: number | undefined,
  maxCrRejects: number,
): { count: number; overLimit: boolean } {
  const count = (current ?? 0) + 1;
  return { count, overLimit: count > maxCrRejects };
}

/**
 * E2：解析某阶段回退/打回上限（reworkLimits[stageId] 覆盖 → 全局默认）。
 * 语义对齐 orc-flow reworkLimitsFor（resolveReworkLimits 注入函数的纯数据等价：
 * workflow sandbox 不能传函数，改传 reworkLimits 映射）。rollbackTo 按**目标阶段**、
 * CR 打回检查按 **CR 阶段自身** 分别调用本函数解析。
 */
export function reworkLimitsFor(
  stageId: string,
  reworkLimits: ReworkLimitsByStage | undefined,
  defaults: { maxRollbacks: number; maxCrRejects: number },
): { maxRollbacks: number; maxCrRejects: number } {
  const override = reworkLimits?.[stageId];
  return {
    maxRollbacks: override?.maxRollbacks ?? defaults.maxRollbacks,
    maxCrRejects: override?.maxCrRejects ?? defaults.maxCrRejects,
  };
}

/**
 * E1：CR 打回超限落态（人工裁决路径 submitDecision reject 超 maxCrRejects）——
 * 阶段保持 needs-review **挂起人工**，记录 failure.code=CR_REJECT_LIMIT 供观测
 * 「评审持续不过，需人工介入」（不再打回重跑，防死循环；与 orc-flow 抛 StateGuardError
 * 提请人工介入同语义，workflow Signal 侧以「不落态 + 留痕」表达）。
 */
export function crRejectLimitState(state: StageState, maxCrRejects: number): StageState {
  const prev = state.failure;
  return {
    ...state,
    failure: {
      code: 'CR_REJECT_LIMIT',
      reason: `CR 打回次数已达上限 ${maxCrRejects}，请人工介入（评审持续不过）`,
      retryable: false,
      occurredAt: prev?.occurredAt ?? workflowNow(),
      attempts: (prev?.attempts ?? 0) + 1,
    },
    updatedAt: workflowNow(),
  };
}

/** 打回共用：needs-review/failed/blocked → in-progress，attempts+1、保留最近 failure、版本递增。 */
function returnToWork(
  state: StageState,
  decision: HumanGateDecision,
  now: string,
  overrides?: { code?: string; reason?: string },
): StageState {
  const prev = state.failure;
  const attempts = (prev?.attempts ?? 0) + 1;
  const fallbackCode =
    decision.decision === 'reject' ? 'REJECTED' : decision.decision === 'request-changes' ? 'REQUEST_CHANGES' : 'RETRY';
  const failure: NonNullable<StageState['failure']> = {
    code: overrides?.code ?? prev?.code ?? fallbackCode,
    reason: overrides?.reason ?? decision.comment ?? prev?.reason ?? `人工打回：${decision.decision}`,
    retryable: true,
    occurredAt: prev?.occurredAt ?? now,
    attempts,
  };
  return {
    ...state,
    status: 'in-progress',
    prevStatus: undefined,
    artifacts: state.artifacts.map((a) => ({ ...a, version: bumpVersion(a.version) })),
    failure,
    updatedAt: now,
  };
}

// ===========================================================================
// 终态判定 / pipeline.json 重生成
// ===========================================================================

/** 单阶段是否终态（done/skipped/blocked/failed）。 */
export function isStageTerminal(state: StageState): boolean {
  return TERMINAL_STATUSES.has(state.status);
}

/** 全部阶段是否终态（workflow 返回条件）。 */
export function isAllTerminal(stages: Readonly<Record<string, StageState>>): boolean {
  return Object.values(stages).every(isStageTerminal);
}

// ===========================================================================
// G-09 挂起等人工（pending_gate 语义）/ G-18 断点续跑（显式观测点）
// ===========================================================================

/**
 * G-09 挂起等人工批准判定（WBS 4.2 pending_gate 语义映射，零契约变更）：
 *  - needs-review / back-to-spec-pending = 「挂起等人工批准」（对应 .status=pending_gate 语义）；
 *  - 挂起是「等人」不是「死等」：无需反复查问，由 submitDecision Signal 唤醒
 *    （workflow 内 condition() 零资源挂起，可等数天，见 workflows.ts waitForDecision）。
 */
export function isGatePending(status: StageState['status']): boolean {
  return status === 'needs-review' || status === 'back-to-spec-pending';
}

/**
 * G-18 断点续跑显式观测点（Query 载荷）：
 * 断点底座 = Temporal durable execution —— workflow 全部状态（stages/paused/decided）都在
 * temporal history 快照，崩溃/重启自动从最后 event 继续，无需手动持久化断点；
 * 本结构是控制面/dashboard 查询「断点在哪、续跑从哪开始」的显式视图。
 */
export interface ResumeCheckpoint {
  workflowId: string;
  projectId: string;
  /** 已完成的阶段（done/skipped，按拓扑序）—— 续跑时无需重跑。 */
  completedStages: string[];
  /** 进行中的阶段（顺序调度下至多一个；仅 activity 执行期间存在）。 */
  inFlightStage?: string;
  /** 挂起等人工批准的阶段（needs-review/back-to-spec-pending）—— 等 submitDecision Signal 唤醒。 */
  needsReviewStages: string[];
  /** workflow 是否已全部终态（true = 无断点可续）。 */
  terminal: boolean;
}

/**
 * 从 stages 内存态推导断点（纯函数、确定性；workflow Query 侧调用，见 workflows.ts）。
 * failed/blocked 亦为终态但非「已完成」，保留在 getPipeline 全量视图，不在此重复。
 */
export function buildResumeCheckpoint(
  workflowId: string,
  projectId: string,
  orderedStageIds: readonly string[],
  stages: Readonly<Record<string, StageState>>,
): ResumeCheckpoint {
  const completedStages: string[] = [];
  const needsReviewStages: string[] = [];
  let inFlightStage: string | undefined;
  for (const stageId of orderedStageIds) {
    const st = stages[stageId];
    if (st === undefined) continue;
    if (st.status === 'done' || st.status === 'skipped') completedStages.push(stageId);
    else if (st.status === 'in-progress') inFlightStage ??= stageId;
    else if (isGatePending(st.status)) needsReviewStages.push(stageId);
  }
  return {
    workflowId,
    projectId,
    completedStages,
    inFlightStage,
    needsReviewStages,
    terminal: isAllTerminal(stages),
  };
}

/** 重生成 pipeline.json 快照（纯函数；stages 为运行时单真相，契约#2）。 */
export function buildPipelineJson(
  projectId: string,
  templateRef: TemplateRef,
  stages: Readonly<Record<string, StageState>>,
): PipelineJson {
  return { projectId, templateRef, stages: { ...stages } };
}

/** 组装 StageState.failure（FAILED/GATE_BLOCKED/执行失败统一入口，语义对齐 flow-engine toFailure）。 */
function toFailure(
  result: StageResult,
  gateReport: StageResult['gateReport'],
  fallbackCode: string,
): NonNullable<StageState['failure']> {
  if (result.failure !== undefined) {
    return {
      code: result.failure.code,
      reason: result.failure.reason,
      retryable: result.failure.retryable,
      attempts: 1,
    };
  }
  if (gateReport !== undefined && gateReport.decision === 'block') {
    return {
      code: 'GATE_BLOCKED',
      reason: `门禁拦截（${gateReport.decidedBy}）`,
      retryable: true,
      attempts: 1,
    };
  }
  return { code: fallbackCode, reason: fallbackCode, retryable: false, attempts: 1 };
}

// ---------------------------------------------------------------------------
// ADR-016 D2：接管判定（纯函数，供 workflow 在 catch 分支调用）
// ---------------------------------------------------------------------------

/**
 * 不可接管的错误类型：编排层能确定「换个执行体也没用」的失败。
 *
 * - `SidecarConfigError`（边车 4xx）：模型名错、参数非法、projectId 不存在——重投只会再错一次。
 * - `SidecarProtocolError`：返回结构对不上契约，属版本错配，冷启动同样对不上。
 *
 * 其余抛错（heartbeat 超时、容器被杀、5xx、网络中断、执行体 OOM）一律视为基础设施故障，
 * 换一代执行体有实际意义。取消不算失败，调用方已在更早的分支处理。
 */
const NON_TAKEOVER_ERROR_TYPES: ReadonlySet<string> = new Set([
  'SidecarConfigError',
  'SidecarProtocolError',
  // ADR-014 D3-1：promptRef 解析失败是配置错误，换执行体重投也一样
  'PromptConfigError',
]);

/**
 * 该错误是否值得换一代执行体重投。
 *
 * Temporal 在 workflow 侧抛的是 `ActivityFailure`，原始错误在 `cause` 上；ActivityFailure
 * 自身没有 `type`（类型信息在 cause），所以只读一层 cause 就够了，再深一层会误判
 * 「乐观重试后包装成 RetryableFailure」的情形。
 */
export function isTakeoverEligible(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return true;
  const cause = (err as { cause?: unknown }).cause;
  if (typeof cause !== 'object' || cause === null) return true;
  const type = (cause as { type?: unknown }).type;
  if (typeof type !== 'string') return true;
  return !NON_TAKEOVER_ERROR_TYPES.has(type);
}

// ---------------------------------------------------------------------------
// 类型再导出（供 workflows.ts / index.ts 使用；纯类型，构建期擦除）
// ---------------------------------------------------------------------------

export type { ArtifactRef };
