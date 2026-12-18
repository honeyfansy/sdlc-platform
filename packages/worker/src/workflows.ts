/**
 * workflows.ts —— Temporal Workflow 定义（ADR-001：Workflow = 流程，DAG 解释执行）。
 *
 * 架构定位（接缝设计 v0.3 §四）：
 *  - **Temporal Workflow = 流程（DAG 解释执行）**：六阶段拓扑调度 + 状态机，
 *    durable execution 断点续跑 —— 状态全部在 workflow 内存（temporal history 快照），
 *    workflow 重启/迁移后从最后一次 event 继续。
 *  - **Temporal Activity = 阶段执行单元**（见 activities.ts）：边车（ToolExecutor）+
 *    门禁（GateChain）+ 人工把关（HITL），I/O 密集全在 activity。
 *  - **Signal = 人工把关 / 干预**：submitDecision / retryStage / transitionStage（门控调度，
 *    阶段 2：manual 阶段上传文档后手动流转）/ pauseStage / resumeStage；
 *    needs-review 用 `condition()` 挂起（零资源挂起，可等数天）。
 *  - **Query = 只读观测**：getPipeline（当前 PipelineJson）、isRunning、getStageConfigs（快照合并后
 *    StageConfig）；G-18 断点续跑显式观测点 getResumeCheckpoint —— 断点续跑底座 = Temporal durable
 *    execution（workflow 状态在 history 快照，重启自动从最后 event 继续），本 Query 从
 *    stages 内存态推导「断点在哪、续跑从哪开始」，供 dashboard/控制面查询。
 *
 * 确定性红线（workflow sandbox）：
 *  - 本文件 + workflow-logic.ts 不 import 任何有 I/O 的模块；时间用 `workflowNow()`（sandbox 时钟）。
 *  - 状态转移只经 workflow-logic 纯函数（workflow 是状态机唯一写者，AT-3）。
 *  - 阶段执行一律经 `proxyActivities`（executeStageActivity），不在 workflow 内做任何 I/O。
 *
 * 对齐 orc-flow 的三项能力（worker 追平）：
 *  - E1（CR 单独打回上限）：CR 阶段（stageId 含 'code-review' / libraryRef='code-review'）verdict=reject 打回
 *    单独计数（crRejectCounts，独立于 rollbackCounts「回退开发次数」），超 maxCrRejects（默认 3）
 *    → 挂起人工不再打回/自动回流（防「评审永远不过」死循环；与 maxRollbacks 分开计数）。
 *  - E2（打回次数按模板可配置）：maxRollbacks / maxCrRejects 可按阶段（模板）配置 —— workflow
 *    sandbox 不能传函数（orc-flow 注入 resolveReworkLimits 纯函数），输入改传**纯数据映射**
 *    `reworkLimits`，rollbackTo（按目标阶段取 maxRollbacks）与 CR 打回检查（按 CR 阶段取
 *    maxCrRejects）均经 workflow-logic 的 reworkLimitsFor() 解析。
 *  - B2（前置校验）：transitionStage 手动流转补前置校验 —— prev hook 实际执行在 activity/客户端侧
 *    （workflow sandbox 禁 I/O，不能调 hookRuntime），workflow 只收判定结果 prevCheckResult，
 *    ok=false → blocked **不流转**（HOOK_PRE_BLOCKED）。
 *
 * 输入：`PipelineWorkflowInput { projectId, snapshot }` —— snapshot 为
 * `ProjectTemplateSnapshot`（nodes + stageConfigs + templateRef，纯数据，随 args 传入）。
 */
import {
  CancellationScope,
  condition,
  defineQuery,
  defineSignal,
  isCancellation,
  proxyActivities,
  setHandler,
  workflowInfo,
} from '@temporalio/workflow';
import type {
  PipelineJson,
  StageAttempt,
  StageConfig,
  StageContext,
  StageNode,
  StageResult,
  StageState,
} from '@dlc/contracts';
import type { HumanGateDecision } from '@dlc/contracts';
import type { ProjectTemplateSnapshot } from '@dlc/contracts-internal';
import type * as activities from './activities.js';

/** 确定性 32 位 hex traceId（workflow sandbox 禁 node:crypto，用纯 JS FNV-1a×4）。 */
function hash32hex(input: string): string {
  let out = '';
  for (let seed = 0; seed < 4; seed += 1) {
    let h = 0x811c9dc5 ^ (seed * 0x01000193);
    for (let i = 0; i < input.length; i += 1) {
      h ^= input.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    out += (h >>> 0).toString(16).padStart(8, '0');
  }
  return out;
}
import {
  abortedState,
  applyDecision,
  buildPipelineJson,
  buildResumeCheckpoint,
  completeManualState,
  createInitialState,
  canceledState,
  crRejectLimitState,
  errDetail,
  failState,
  isAllTerminal,
  isCrStage,
  isManualStage,
  isReady,
  isStageTerminal,
  isTakeoverEligible,
  nextCrRejectCount,
  nextStatus,
  prevCheckBlockedState,
  retryState,
  reworkLimitsFor,
  shouldAutoRework,
  shouldHumanGate,
  startState,
  topoOrder,
  workflowNow,
  type ResumeCheckpoint,
  type ReworkLimitsByStage,
} from './workflow-logic.js';
import { executeStageActivityProxyOptions } from './workflow-activity-proxy-options.js';
export type { ResumeCheckpoint, ReworkLimitsByStage, StageReworkLimits } from './workflow-logic.js';

// ---------------------------------------------------------------------------
// 类型 / 常量
// ---------------------------------------------------------------------------

/** workflow 输入：项目 + 已合并锁定的模板快照（纯数据，可序列化）。 */
export interface PipelineWorkflowInput {
  projectId: string;
  snapshot: ProjectTemplateSnapshot;
  /**
   * 门控调度（阶段 2）：true 时 manual 阶段不自动 advance，停在 pending 等
   * transitionStage Signal（语义对齐 orc-flow FlowEngineOptions.gateManualStages）；默认 false 全自动。
   */
  gateManualStages?: boolean;
  /**
   * 小循环自动回流（#2）：true 时「失败可重试 + 节点配置 rejectToStepKey」自动回退重跑
   * （语义对齐 orc-flow FlowEngineOptions.autoRework）；默认 false = 保持人工打回（向后兼容）。
   */
  autoRework?: boolean;
  /** 单阶段回退次数上限（防死循环，对应 orc-flow maxRollbacks）；默认 3。E2：reworkLimits 可按阶段覆盖。 */
  maxRollbacks?: number;
  /**
   * CR 打回次数上限（E1：CR 单独打回上限，独立于 maxRollbacks）。CR 阶段（stageId 含 'code-review' 或
   * libraryRef='code-review'）因 verdict=reject 打回（自动回流路径 + 人工 submitDecision reject 裁决路径）
   * **单独计数**（crRejectCounts），超限挂起人工不再打回/回流（防「评审永远不过」死循环）。默认 3。
   * E2：reworkLimits 可按阶段覆盖。
   */
  maxCrRejects?: number;
  /**
   * 打回次数按阶段（模板）可配置（E2）。workflow 是 sandbox **不能传函数**（orc-flow 用注入的
   * resolveReworkLimits 纯函数），故输入改为**纯数据映射** `reworkLimits: stageId → {maxRollbacks?,
   * maxCrRejects?}`（调用方/组合根把模板解析结果展开传入，如 orc-config createReworkLimitsResolver
   * 的输出按 stageId 收集）；字段缺省 / undefined = 走全局默认（向后兼容）。
   * rollbackTo 按**目标阶段**取 maxRollbacks、CR 打回检查按 **CR 阶段自身**取 maxCrRejects
   * （语义对齐 orc-flow reworkLimitsFor）。
   */
  reworkLimits?: ReworkLimitsByStage;
  /**
   * Agent Profile 决议快照（段 A，纯数据映射）：stageId → {profileId, agentId, modelId}。
   * workflow 是 sandbox 不能传函数，由组合根（api）在 start 前按项目解析好展开传入；
   * buildStageContext 据此填 StageContext.agentProfile（缺省/未命中 → sidecar 回落 env 默认）。
   */
  agentProfiles?: Record<string, NonNullable<StageContext['agentProfile']>>;
  /**
   * 预算熔断（ADR-015 P1）：整条 pipeline 的 token 上限，缺省不限。
   *
   * 结算是**阶段级**的：每跑完一个阶段累加 `StageResult.metrics.tokens`，超过上限就不再调度
   * 后续阶段，整条按 `aborted.by='budget'` 收口。不做运行中打断——那需要侧车进度流（P2），
   * 也是 P1 刻意不承诺的边界：能兜住「越跑越贵」，不承诺「立刻停」。
   */
  tokenBudget?: number;
  /**
   * 接管上限（ADR-016 D6）：同一次 attempt 内最多换几次执行体，缺省 1。
   *
   * 上限为 1 的理由：一次接管能救「机器抖动 / 容器被 kill」；同一次 attempt 连续死两次说明
   * 是任务本身的问题（OOM 型的任务多大都会 OOM），继续接力只会把集群变成放大器。超限即
   * 落 failed，交人工判断是否值得开新 attempt。
   */
  maxTakeovers?: number;
}

/** submitDecision Signal 载荷（AT-5 命令信封：requestId 幂等）。 */
export interface SubmitDecisionSignalInput {
  requestId: string;
  projectId: string;
  stageId: string;
  decision: HumanGateDecision;
}

/** retryStage Signal 载荷（failed/blocked 显式重执行）。 */
export interface RetryStageSignalInput {
  requestId: string;
  projectId: string;
  stageId: string;
  reason?: string;
}

/** transitionStage Signal 载荷（门控调度阶段 2：manual 阶段人上传文档后手动流转，AT-5 幂等）。 */
export interface TransitionStageSignalInput {
  requestId: string;
  projectId: string;
  stageId: string;
  /**
   * B2 前置校验结果（可选）：prev hook 实际执行在 activity/客户端侧（workflow sandbox 禁 I/O，
   * 不能调 hookRuntime —— 见文件头注释），workflow 只收判定结果。ok=false → 阶段 blocked **不流转**
   * （failure.code=HOOK_PRE_BLOCKED）；缺省 undefined = 未做前置校验（兼容旧调用方 / 未接线
   * hookRuntime 的场景，行为同 orc-flow 未注入 hookRuntime）。
   * 注：FlowEngine.transitionStage（contracts-internal）契约冻结无此字段（零契约变更），
   * 由直连 Signal 的调用方（客户端侧跑 prev hook 后）携带；契约解冻后并入 TransitionStageInput。
   */
  prevCheckResult?: { ok: boolean; violations: string[] };
}

/** pauseStage / resumeStage Signal 载荷（观测侧唯一反向控制 I-09）。 */
export interface PauseStageSignalInput {
  projectId: string;
  stageId: string;
  reason?: string;
}

/**
 * cancelStage Signal 载荷（ADR-015 P0 人止损）。
 *
 * 语义：**阶段级**取消。在飞 activity 被取消 → 阶段落 `failed` + `failure.code=USER_CANCELED`
 * + `canceledBy`；下游依赖不满足保持 pending，等人工选「retryStage 重做」还是「abortPipeline 放弃」。
 * 与 pauseStage 的区别：pause 是「跑完但不落态」，cancel 是「现在就停，结果作废」。
 * 幂等：已终态阶段 no-op。
 */
export interface CancelStageSignalInput {
  projectId: string;
  stageId: string;
  /** 缺省 user（人工止损）；budget 由预算熔断器发起；scale_in 由编排侧缩容发起 */
  by?: 'user' | 'budget' | 'scale_in';
  reason?: string;
}

/**
 * abortPipeline Signal 载荷（ADR-015 P0 放弃整条）。
 *
 * 语义：在飞 activity 取消；in-progress / needs-review 阶段落 failed（USER_CANCELED），
 * 未开始的 pending 阶段落 failed（PIPELINE_ABORTED）；`PipelineJson.aborted` 留痕；
 * workflow 退出终态，retryStage / transitionStage 一律拒绝。
 */
export interface AbortPipelineSignalInput {
  projectId: string;
  by: 'user' | 'budget';
  reason?: string;
}

/**
 * steerStage Signal 载荷（ADR-015 P2 运行中人工插话）。
 *
 * 语义：只对「当前正在执行」的阶段生效（in-progress 且 activeStageId 匹配）；取消在飞
 * CancellationScope → 同一 attempt 内 epoch+1 重投，累计 steerMessages 随 StageContext 下发，
 * 由侧车注入提示词。不是新 attempt，阶段状态机不变；上限 10 次防死循环。
 */
export interface SteerStageSignalInput {
  projectId: string;
  stageId: string;
  text: string;
  /** 写入人（仅人类用户名，由 API 登录态注入） */
  by: string;
}

/**
 * 活动代理配置（见 workflow-activity-proxy-options.ts —— 纯数据，单测可锁定）：
 * executeStageActivity 抛错（边车 HTTP 超时/网络抖动等 infra 瞬时故障）由 Temporal **自动重试**
 * （最大 3 次，30s → 60s 退避，封顶 5m），不再停在 failed 等人工点「重试」；
 * GATE_BLOCKED / FAILED 是**返回值**不是抛错，不触发 activity 重试（QC-05：门禁/CR 打回仍走
 * 显式 retry-stage Signal / autoRework 回流）。
 */
const { executeStageActivity } = proxyActivities<typeof activities>(executeStageActivityProxyOptions);

// ---------------------------------------------------------------------------
// Signal / Query 定义（client 侧 import 复用）
// ---------------------------------------------------------------------------

/** 人工把关决策（approve / reject / request-changes）。 */
export const submitDecisionSignal = defineSignal<[SubmitDecisionSignalInput]>('submitDecision');
/** 显式重跑（仅 failed/blocked 有效）。 */
export const retryStageSignal = defineSignal<[RetryStageSignalInput]>('retryStage');
/** 手动流转 manual 阶段（门控调度阶段 2：上传文档后触发流转，pending→start→done）。 */
export const transitionStageSignal = defineSignal<[TransitionStageSignalInput]>('transitionStage');
/** 暂停（pending/in-progress 阶段冻结，不启动/挂起结果）。 */
export const pauseStageSignal = defineSignal<[PauseStageSignalInput]>('pauseStage');
/** 恢复。 */
export const resumeStageSignal = defineSignal<[PauseStageSignalInput]>('resumeStage');
/** 取消单个阶段（ADR-015 P0：在飞执行立即停止，落 USER_CANCELED，可 retryStage 重做）。 */
export const cancelStageSignal = defineSignal<[CancelStageSignalInput]>('cancelStage');
/** 放弃整条 pipeline（ADR-015 P0：收口全部未终态阶段，退出终态，不再接受调度）。 */
export const abortPipelineSignal = defineSignal<[AbortPipelineSignalInput]>('abortPipeline');
/** 运行中人工插话（ADR-015 P2：取消在飞执行并以 epoch+1 重投，携带 steerMessages）。 */
export const steerStageSignal = defineSignal<[SteerStageSignalInput]>('steerStage');
/** 当前 PipelineJson 快照。 */
export const getPipelineQuery = defineQuery<PipelineJson>('getPipeline');
/** workflow 是否仍在运行（存在非终态阶段）。 */
export const isRunningQuery = defineQuery<boolean>('isRunning');
/** 快照的合并后 StageConfig（含 humanGate.tier 三档；对齐 FlowEngineImpl.getStageConfigs）。 */
export const getStageConfigsQuery = defineQuery<Record<string, StageConfig>>('getStageConfigs');

/**
 * G-18 断点续跑显式观测点（Query）。
 * 断点续跑底座 = Temporal durable execution：workflow 状态（stages/paused/decided）全部在
 * temporal history 快照中，进程崩溃/重启后自动从最后一次 event 继续，无需手动持久化断点；
 * 本 Query 是**显式断点观测点**：从 stages 内存态推导「已完成（done/skipped）/ 进行中
 * （in-progress）/ 挂起等人工（needs-review/back-to-spec-pending）」，供 dashboard/控制面
 * 查询「断点在哪、续跑从哪开始」。
 */
export const getResumeCheckpointQuery = defineQuery<ResumeCheckpoint>('getResumeCheckpoint');

// ---------------------------------------------------------------------------
// Workflow 主体
// ---------------------------------------------------------------------------

/**
 * sdlcPipelineWorkflow —— 项目级 SDLC 流程编排（DAG 解释执行 + durable 断点续跑）。
 *
 * 调度模型（与 orc-flow FlowEngineImpl.advance 对齐）：
 *  1. 初始化：全部阶段 pending（mode:skip → skipped 终态）。
 *  2. 循环（按拓扑序反复扫描）：找「pending 且 readiness 门通过且未暂停」的阶段 →
 *     置 in-progress → proxyActivities 调 executeStageActivity → nextStatus 落态；
 *     落 needs-review → `condition()` 挂起等 submitDecision Signal。
 *  3. 无进展且未终态 → `condition()` 等外部信号（retry/resume/decision）驱动的状态变化。
 *  4. 全部阶段终态（done/skipped/blocked/failed）→ 返回最终 PipelineJson。
 *
 * 防双跑：由 client 侧 `workflowIdReusePolicy: REJECT_DUPLICATE` + `workflowId={namespace}:{projectId}`
 * 保证（本 workflow 不感知；二次 start 由 client 捕获 WorkflowExecutionAlreadyStartedError）。
 */
export async function sdlcPipelineWorkflow(input: PipelineWorkflowInput): Promise<PipelineJson> {
  const { projectId, snapshot } = input;
  // G-18：workflowId 供断点观测（确定性，replay 恒定；见 getResumeCheckpoint）。
  const workflowId = workflowInfo().workflowId;
  // 门控调度（阶段 2）/ 小循环自动回流（#2）开关（语义对齐 orc-flow FlowEngineOptions）。
  const gateManualStages = input.gateManualStages ?? false;
  const autoRework = input.autoRework ?? false;
  const maxRollbacks = input.maxRollbacks ?? 3;
  // E1：CR 打回单独上限（默认 3，独立于 maxRollbacks）。
  const maxCrRejects = input.maxCrRejects ?? 3;
  // E2：全局默认上限（reworkLimits 按阶段覆盖时缺省回退到这两个值）。
  const defaultLimits = { maxRollbacks, maxCrRejects };
  // Kahn 拓扑排序 + 环检测（F-1005 #1/#2）；有环 → workflow 直接失败（确定性错误）。
  const orderedStageIds = topoOrder(snapshot.nodes);
  const nodes = new Map<string, StageNode>(snapshot.nodes.map((n: StageNode) => [n.stageId, n]));

  // 运行时单真相：stages（唯一写者 = 本 workflow；所有变更经 workflow-logic 纯函数）。
  const stages: Record<string, StageState> = {};
  for (const node of snapshot.nodes) {
    stages[node.stageId] = createInitialState(node, workflowNow());
  }

  // 控制面（全部为 workflow 内存状态，durable 快照）。
  const paused = new Set<string>();
  /**
   * ADR-015 P0：stageId → 待执行的取消请求。
   * signal handler 只登记，真正落态在 runStage 的 catch（或 handler 内对无在飞执行的阶段直接落态）。
   */
  const cancelRequests = new Map<
    string,
    { by: 'user' | 'budget' | 'scale_in'; reason?: string }
  >();
  /** ADR-015 P0：整条放弃留痕。一旦设置，workflow 不再调度任何阶段、拒绝 retry/transition。 */
  let aborted: PipelineJson['aborted'] | undefined;
  /** 预算熔断（ADR-015 P1）：已结算 token 累计；仅 workflow 内确定性算术，可安全 replay。 */
  let tokensSpent = 0;
  const tokenBudget = input.tokenBudget;
  /** 接管上限（ADR-016 D6）：缺省 1，非法值（负/非整数）回落 1。 */
  const maxTakeovers =
    typeof input.maxTakeovers === 'number' &&
    Number.isInteger(input.maxTakeovers) &&
    input.maxTakeovers >= 0
      ? input.maxTakeovers
      : 1;
  /** 当前在飞阶段的取消作用域（signal handler 只能 cancel 它，不能直接动 activity）。 */
  let activeScope: CancellationScope | undefined;
  let activeStageId: string | undefined;
  const decided = new Set<string>();
  const pendingDecisions = new Map<string, HumanGateDecision>();
  /** 已处理命令 requestId（AT-5 幂等；transitionStage 幂等去重）。 */
  const processedRequests = new Set<string>();
  /** 回退目标阶段 → 已回退次数（rejectToStepKey 防死循环阈值，语义对齐 orc-flow rollbackCounts）。 */
  const rollbackCounts = new Map<string, number>();
  /** CR 阶段 → 已打回次数（E1：verdict=reject 自动回流 / 人工 reject 裁决，独立于 rollbackCounts）。 */
  const crRejectCounts = new Map<string, number>();
  /**
   * 阶段执行尝试日志（stageId → 追加式历史）：每次进入执行（runStage/手动流转）记一条
   * 「in-progress」，落终态时补 status/failure/gateReport/endedAt。独立于 stages 状态 ——
   * rollbackTo 复位、重试、done 后都保留，供看板展示「第几次失败 / 重试成功」。
   *
   * 语义（attempt = 一次真实执行）：
   *  - runStage 执行结束 → endAttempt(该轮结果状态 done/failed/blocked/needs-review)；
   *  - needs-review（执行成功、等人工）→ endAttempt(needs-review)；随后人工 approve 把同一条
   *    needs-review 收口为 done（finalizeAttempt）；打回（reject/request-changes）保持该条
   *    needs-review（评审未过），下一次 runStage 自然开新条；
   *  - 显式重试（retryStage）/自动回流（rollbackTo 复位后重跑）→ runStage 开新条。
   */
  // ===========================================================================
  // 阶段执行尝试日志（attempts，批次2：#2 重试留痕）
  // 语义：一条 attempt = 一次真实执行轮次（runStage 的一次 agent/工具执行，或 manual 阶段的
  // 一次手动流转）。随 workflow durable；rollbackTo 复位、重试、done 后都保留，供看板展示
  // 「第几次执行、失败原因、重试成功」。读侧经 pipelineJson() 合并进各 stage.attempts。
  //   - runStage 执行开始 openAttempt；执行落态（done/failed/blocked/needs-review）endAttempt 收口；
  //   - needs-review（执行完成等人工）先收口为 needs-review，approve → 同一 seq 改 done，
  //     reject/request-changes → 该条标 failure 留痕，随后 runStage 重入自动开新 seq；
  //   - retryStage / auto-rework / reject 打回后阶段回 in-progress → 下一次 runStage 开新 seq。
  // ===========================================================================
  const attemptsByStage = new Map<string, StageAttempt[]>();
  /** stageId → 下一次 runStage 的触发原因（retry/auto-rework），open 时消费。 */
  const reentryTriggerByStage = new Map<string, NonNullable<StageAttempt['trigger']>>();

  /** 开启一次尝试：末条不是 in-progress 时 push 新条（防 runStage 重入重复开）。 */
  function openAttempt(stageId: string): void {
    const list = attemptsByStage.get(stageId) ?? [];
    if (list.length > 0 && list[list.length - 1]!.status === 'in-progress') return;
    const seq = list.length + 1;
    const trigger = reentryTriggerByStage.get(stageId);
    if (trigger !== undefined) reentryTriggerByStage.delete(stageId);
    const startedAt = workflowNow();
    const attempt: StageAttempt = {
      seq,
      epoch: 0, // ADR-016 D1：首次执行 = 第 0 代执行体；接管时 +1
      status: 'in-progress',
      startedAt,
      endedAt: startedAt,
      ...(trigger !== undefined ? { trigger } : {}),
    };
    list.push(attempt);
    attemptsByStage.set(stageId, list);
  }

  /** 接管留痕（ADR-016 D1/D8）：把进行中尝试的 epoch 推到最新一代。 */
  function bumpAttemptEpoch(stageId: string, epoch: number): void {
    const list = attemptsByStage.get(stageId);
    if (list === undefined || list.length === 0) return;
    const last = list[list.length - 1]!;
    if (last.status !== 'in-progress') return;
    list[list.length - 1] = { ...last, epoch };
  }

  /** 收口进行中的尝试为某终态（done/failed/blocked/needs-review），带本轮 failure/gateReport/trigger。 */
  function endAttempt(
    stageId: string,
    status: Exclude<StageAttempt['status'], 'in-progress'>,
    extra?: {
      failure?: StageAttempt['failure'];
      gateReport?: StageAttempt['gateReport'];
      trigger?: StageAttempt['trigger'];
    },
  ): void {
    const list = attemptsByStage.get(stageId);
    if (list === undefined || list.length === 0) return;
    const last = list[list.length - 1]!;
    if (last.status !== 'in-progress') return;
    list[list.length - 1] = {
      ...last,
      status,
      endedAt: workflowNow(),
      ...(extra?.failure !== undefined ? { failure: extra.failure } : {}),
      ...(extra?.gateReport !== undefined ? { gateReport: extra.gateReport } : {}),
      ...(extra?.trigger !== undefined ? { trigger: extra.trigger } : {}),
    };
    attemptsByStage.set(stageId, list);
  }

  /**
   * ADR-015 P0：把一次被取消的执行落态为 failed + USER_CANCELED（并收口 attempt）。
   * catch 分支（activity 抛取消）与正常返回分支（跑完才发现已被取消）共用，保证「取消意图
   * 一定赢过刚跑完的结果」。
   */
  function landCanceled(stageId: string): void {
    const req =
      cancelRequests.get(stageId) ??
      ({
        by: aborted?.by ?? 'user',
        ...(aborted?.reason !== undefined ? { reason: aborted.reason } : {}),
      } as { by: 'user' | 'budget' | 'scale_in'; reason?: string });
    cancelRequests.delete(stageId);
    const current = stages[stageId];
    if (current === undefined || isStageTerminal(current)) return;
    const landed = canceledState(current, req, workflowNow());
    stages[stageId] = landed;
    endAttempt(stageId, 'failed', { failure: landed.failure });
  }

  /**
   * 人工裁决收口：仅作用于末条 needs-review/in-progress 尝试：
   *  - approve → 同一 seq 收口为 done（执行成功 + 人工放行，不新增轮次）；
   *  - reject/request-changes → 该条留 failure（评审未过）+ trigger，保持 needs-review 语义，
   *    后续 runStage 重入自然开新 seq。
   */
  function finalizeAttempt(
    stageId: string,
    decision: Extract<HumanGateDecision['decision'], 'approve' | 'reject' | 'request-changes'>,
    comment?: string,
  ): void {
    const list = attemptsByStage.get(stageId);
    if (list === undefined || list.length === 0) return;
    const last = list[list.length - 1]!;
    if (last.status === 'done' || last.status === 'failed' || last.status === 'blocked') return;
    if (decision === 'approve') {
      list[list.length - 1] = { ...last, status: 'done', endedAt: workflowNow(), trigger: 'approve' };
    } else {
      const code = decision === 'reject' ? 'REJECTED' : 'REQUEST_CHANGES';
      list[list.length - 1] = {
        ...last,
        status: 'needs-review',
        endedAt: workflowNow(),
        failure: {
          code,
          reason: comment?.trim() || `人工打回：${decision}`,
          retryable: true,
          occurredAt: workflowNow(),
        },
        trigger: decision === 'reject' ? 'reject' : 'request-changes',
      };
    }
    attemptsByStage.set(stageId, list);
  }

  /**
   * PipelineJson（读侧）：把 attemptsByStage 合并进各阶段输出。
   * attempts 独立于 stages 状态机（rollback 不清空、done 后仍保留），仅读侧合并，
   * 供看板展示「第几次执行、失败原因、重试成功」而不影响 stage 状态机。
   */
  function pipelineJson(): PipelineJson {
    const base = buildPipelineJson(projectId, snapshot.templateRef, stages);
    const merged: Record<string, StageState> = {};
    for (const [stageId, state] of Object.entries(base.stages)) {
      const attempts = attemptsByStage.get(stageId);
      merged[stageId] = attempts !== undefined && attempts.length > 0 ? { ...state, attempts } : state;
    }
    return { ...base, stages: merged, ...(aborted !== undefined ? { aborted } : {}) };
  }

  // ---- Signal / Query 处理器（同步、确定性；只改内存状态，不做 I/O）----
  setHandler(submitDecisionSignal, (sig: SubmitDecisionSignalInput) => {
    const cur = stages[sig.stageId];
    if (cur === undefined) return;
    if (processedRequests.has(sig.requestId)) return; // AT-5 幂等（先于状态守卫；E1 CR 计数防重）
    if (cur.status === 'needs-review') {
      // E1：CR 阶段 verdict=reject 打回（人工裁决路径）单独计数，独立于「回退开发次数」
      // （rollbackCounts/maxRollbacks）。超过 maxCrRejects → 不再打回，阶段保持 needs-review
      // **挂起人工**（防「评审永远不过」死循环；对齐 orc-flow submitDecision 的 CR 分支 ——
      // 其抛 StateGuardError 提请人工介入，Signal 侧以「不落态 + failure 留痕」表达）。
      if (sig.decision.decision === 'reject' && isCrStage(nodes.get(sig.stageId))) {
        const limits = reworkLimitsFor(sig.stageId, input.reworkLimits, defaultLimits);
        const cr = nextCrRejectCount(crRejectCounts.get(sig.stageId), limits.maxCrRejects);
        crRejectCounts.set(sig.stageId, cr.count);
        if (cr.overLimit) {
          processedRequests.add(sig.requestId); // 幂等消费该请求（对齐 orc-flow：requestId 已入 processedRequests）
          stages[sig.stageId] = crRejectLimitState(cur, limits.maxCrRejects);
          return;
        }
      }
      // 决策落态（approve→done / reject·request-changes→in-progress attempts+1）。
      stages[sig.stageId] = applyDecision(cur, sig.decision);
      // 尝试日志：approve = 该轮执行产物被放行 → 末条 needs-review/in-progress 尝试收口 done；
      // reject / request-changes = 打回 → 末条尝试标 needs-review + failure 留痕（评审未过），
      // 并预置下一次 runStage 的 trigger（新轮次重执行）。
      finalizeAttempt(sig.stageId, sig.decision.decision, sig.decision.comment);
      if (sig.decision.decision === 'reject' || sig.decision.decision === 'request-changes') {
        reentryTriggerByStage.set(sig.stageId, sig.decision.decision);
      }
      decided.add(sig.stageId);
      processedRequests.add(sig.requestId);
    } else {
      // 早到决策（阶段尚未挂起）：暂存，等该阶段进入 needs-review 后消费。
      pendingDecisions.set(sig.stageId, sig.decision);
      processedRequests.add(sig.requestId);
    }
  });

  setHandler(retryStageSignal, (sig: RetryStageSignalInput) => {
    if (aborted !== undefined) return; // ADR-015：整条已放弃 → 拒绝重跑（abort 是终态）
    const cur = stages[sig.stageId];
    if (cur === undefined) return;
    if (cur.status === 'failed' || cur.status === 'blocked') {
      // 显式重试：预置尝试日志 trigger=retry（下一次 runStage 开新轮时消费）。
      reentryTriggerByStage.set(sig.stageId, 'retry');
      stages[sig.stageId] = retryState(cur, sig.reason);
    }
  });

  /**
   * 手动流转 manual 阶段（门控调度，阶段 2；对齐 orc-flow transitionStage）：
   * 人上传文档后触发 → **prev hook 前置校验（B2：查上游文档，进入阶段一次性前置校验）** →
   * pending→in-progress→done（manual 阶段产物是人上传的文档，无 AI 执行体）。
   * 仅 pending + mode=manual 阶段可流转；requestId 幂等（AT-5）；非法目标静默忽略（与其它
   * Signal 处理器同风格，不因非法信号 fail workflow）。
   *
   * B2 sandbox 取舍：prev hook 的实际执行（collectUpstreamDocuments + hookRuntime.runHooks）
   * 是 I/O，workflow sandbox 不能做 —— 故由 activity/客户端侧跑 hook 后把**判定结果**
   * `prevCheckResult { ok, violations }` 随 Signal 传入；ok=false → 阶段 blocked **不流转**
   * （failure.code=HOOK_PRE_BLOCKED，对齐 orc-flow transitionStage 的 prev hook 阻断语义）。
   * 缺省 undefined = 未做前置校验（未接线 hookRuntime 时跳过，向后兼容）。
   */
  setHandler(transitionStageSignal, (sig: TransitionStageSignalInput) => {
    if (aborted !== undefined) return; // ADR-015：整条已放弃 → 拒绝流转
    const cur = stages[sig.stageId];
    if (cur === undefined) return;
    if (processedRequests.has(sig.requestId)) return; // AT-5 幂等（先于状态守卫）
    if (cur.status !== 'pending') return;
    if (!isManualStage(nodes.get(sig.stageId))) return;
    // B2 前置校验：ok=false → blocked 不流转（幂等消费该请求，修复上游文档后须用新 requestId 重试）。
    if (sig.prevCheckResult !== undefined && sig.prevCheckResult.ok === false) {
      processedRequests.add(sig.requestId);
      const now = workflowNow();
      const blocked = prevCheckBlockedState(cur, sig.prevCheckResult.violations, now);
      stages[sig.stageId] = blocked;
      // 尝试日志：手动流转前置自检未过 → 该轮尝试收口 blocked（HOOK_PRE_BLOCKED）。
      openAttempt(sig.stageId);
      endAttempt(sig.stageId, 'blocked', {
        failure: blocked.failure,
        trigger: 'transition',
      });
      return;
    }
    processedRequests.add(sig.requestId);
    const now = workflowNow();
    openAttempt(sig.stageId);
    stages[sig.stageId] = completeManualState(startState(cur, now), now);
    endAttempt(sig.stageId, 'done', { trigger: 'transition' });
  });

  setHandler(pauseStageSignal, (sig: PauseStageSignalInput) => {
    const cur = stages[sig.stageId];
    if (cur === undefined) return;
    if (cur.status === 'pending' || cur.status === 'in-progress') {
      paused.add(sig.stageId);
    }
  });

  setHandler(resumeStageSignal, (sig: PauseStageSignalInput) => {
    paused.delete(sig.stageId);
  });

  /**
   * ADR-015 P0 取消单个阶段。
   *
   * 分两种情况：
   *  - 有在飞 activity（in-progress 且就是当前执行阶段）→ 登记 cancelRequests + cancel 作用域，
   *    落态与 attempt 收口由 runStage 的 catch 完成（此处不能直接改状态：activity 取消是异步的，
   *    提前改状态会让 activity 正常返回时覆盖取消结果）；
   *  - 无在飞 activity（pending / needs-review / back-to-spec-pending）→ 立即落态，无 attempt 可收口
   *    （pending 尚未 openAttempt；needs-review 的 attempt 已在落 needs-review 时收口）。
   * 已终态或整条已放弃 → no-op（幂等）。
   */
  /**
   * ADR-015 P2 steer：仅人类可写入（API 从登录态注入 by），只对当前在飞阶段生效。
   * 记录消息并取消在飞作用域，由 runStage 的 catch 以 epoch+1 重投（不新开 attempt）。
   */
  const steerMessagesByStage = new Map<string, NonNullable<StageContext['steerMessages']>>();
  const steerRestart = new Set<string>();
  const MAX_STEERS_PER_ATTEMPT = 10;
  let steerCount = 0;
  setHandler(steerStageSignal, (sig: SteerStageSignalInput) => {
    if (aborted !== undefined) return;
    const cur = stages[sig.stageId];
    if (cur === undefined || isStageTerminal(cur)) return;
    if (cur.status !== 'in-progress' || activeStageId !== sig.stageId) return;
    if (steerCount >= MAX_STEERS_PER_ATTEMPT) return;
    const list = steerMessagesByStage.get(sig.stageId) ?? [];
    list.push({ text: sig.text, by: sig.by, at: workflowNow() });
    steerMessagesByStage.set(sig.stageId, list);
    steerCount += 1;
    steerRestart.add(sig.stageId);
    activeScope?.cancel();
  });

  setHandler(cancelStageSignal, (sig: CancelStageSignalInput) => {
    if (aborted !== undefined) return;
    const cur = stages[sig.stageId];
    if (cur === undefined || isStageTerminal(cur)) return;
    const req = { by: sig.by ?? 'user', ...(sig.reason !== undefined ? { reason: sig.reason } : {}) };
    if (cur.status === 'in-progress' && activeStageId === sig.stageId) {
      cancelRequests.set(sig.stageId, req);
      activeScope?.cancel();
      return;
    }
    stages[sig.stageId] = canceledState(cur, req, workflowNow());
    endAttempt(sig.stageId, 'failed', { failure: stages[sig.stageId]?.failure });
  });

  /**
   * ADR-015 P0/P1 放弃整条 pipeline（人工放弃与人预算熔断共用）。
   *
   * 顺序很重要：先登记 aborted（让主循环与信号处理器立刻拒绝新调度），再 cancel 在飞作用域，
   * 最后收口未终态阶段。in-progress / needs-review → 按发起方落 USER_CANCELED / BUDGET_EXCEEDED
   * （真实执行被撤销）；pending → PIPELINE_ABORTED（从未开始）。全部落终态后主循环退出。
   */
  function abortPipelineNow(by: 'user' | 'budget', reason?: string): void {
    if (aborted !== undefined) return; // 幂等：只认第一次
    aborted = { by, ...(reason !== undefined ? { reason } : {}), at: workflowNow() };
    activeScope?.cancel();
    for (const [stageId, cur] of Object.entries(stages)) {
      if (isStageTerminal(cur)) continue;
      const started = cur.status === 'in-progress' || cur.status === 'needs-review';
      stages[stageId] = started
        ? canceledState(cur, { by, ...(reason !== undefined ? { reason } : {}) }, workflowNow())
        : abortedState(cur, by, workflowNow());
      endAttempt(stageId, 'failed', {
        ...(stages[stageId]?.failure !== undefined ? { failure: stages[stageId]?.failure } : {}),
      });
    }
  }

  setHandler(abortPipelineSignal, (sig: AbortPipelineSignalInput) => {
    abortPipelineNow(sig.by, sig.reason);
  });

  setHandler(getPipelineQuery, () => pipelineJson());
  setHandler(isRunningQuery, () => !isAllTerminal(stages));
  // 快照的合并后 StageConfig（含 humanGate.tier 三档；对齐 FlowEngineImpl.getStageConfigs）。
  setHandler(getStageConfigsQuery, () => snapshot.stageConfigs);
  // G-18 断点续跑显式观测点：从 stages 内存态推导（纯函数、确定性，见 workflow-logic.ts）。
  setHandler(getResumeCheckpointQuery, () =>
    buildResumeCheckpoint(workflowId, projectId, orderedStageIds, stages),
  );

  // ---- 调度循环 ----
  while (!isAllTerminal(stages)) {
    let progressed = false;
    if (aborted !== undefined) break; // ADR-015：整条放弃后不再调度（等 isAllTerminal 收尾）
    for (const stageId of orderedStageIds) {
      const cur = stages[stageId];
      if (cur === undefined) continue;
      if (cur.status !== 'pending' && cur.status !== 'in-progress') continue;
      if (paused.has(stageId)) continue;
      // pending 需过 readiness 门；in-progress（reject/retry 打回）直接重执行。
      if (cur.status === 'pending' && !isReady(stageId, stages, nodes).ready) continue;
      // 门控调度（阶段 2）：gateManualStages 开启时 manual 阶段不自动跑，停在 pending 等
      // transitionStage Signal（与 orc-flow advance 的跳过分支对齐）。
      if (gateManualStages && isManualStage(nodes.get(stageId))) continue;

      await runStage(stageId);
      progressed = true;

      // ADR-015 P1 预算熔断：阶段级结算，超限就整条收口（不再调度后续阶段）。
      // 先于 needs-review 等待判定——预算耗尽时不该再挂起等人来做决定。
      if (budgetExceeded()) {
        abortPipelineNow('budget', `token 预算耗尽：已结算 ${tokensSpent} > 上限 ${tokenBudget}`);
        break;
      }

      // 人工把关：阶段进入 needs-review → 挂起等 submitDecision Signal（零资源，可数天）。
      if (stages[stageId]?.status === 'needs-review') {
        await waitForDecision(stageId);
        progressed = true;
      }
    }

    if (!progressed) {
      // 无就绪可执行阶段（如 pause 冻结 / 门控 manual 等待 transition / 等外部信号）→ 挂起直到
      // 状态被信号改变。全部终态时立即唤醒收尾（transitionStage 可能让最后一个阶段直接终态，
      // 此时 isAllTerminal 从 false 变 true，主循环需从 condition 挂起中醒来退出）。
      await condition(
        () => isAllTerminal(stages) || hasSchedulableWork(orderedStageIds, stages, nodes, paused, gateManualStages),
      );
    }
  }

  return pipelineJson();

  // -------------------------------------------------------------------------
  // 内部实现（闭包内，workflow 确定性）
  // -------------------------------------------------------------------------

  /** 预算是否耗尽（ADR-015 P1）：未设上限 = 永不熔断。 */
  function budgetExceeded(): boolean {
    return tokenBudget !== undefined && tokensSpent > tokenBudget;
  }

  /** 执行单个阶段：pending→in-progress → activity（边车+门禁+人工登记）→ nextStatus 落态。 */
  async function runStage(stageId: string): Promise<void> {
    const cur = stages[stageId];
    if (cur === undefined) return;
    // ADR-015 P2：steer 指令只在本次 runStage（当前 attempt）内有效，新 attempt 不继承旧插话。
    steerMessagesByStage.delete(stageId);
    steerRestart.delete(stageId);
    steerCount = 0;
    // 尝试日志：新一轮执行（pending 首跑 / failed·blocked 重跑 / reject·打回后重入）开一条。
    openAttempt(stageId);
    if (cur.status === 'pending') {
      stages[stageId] = startState(cur, workflowNow());
    }
    const cfg = resolveStageConfig(stageId);
    const ctx = buildStageContext(stageId);
    let result: StageResult;
    // ADR-016 P1a：接管循环。key = 同一 attempt 内换执行体重投，epoch 递增、seq 不变。
    // 传下去的是「第几代执行体」，侧车据此在同 workspace 里续做（P1b 消费）；P1a 只保证
    // 编排层不会因为机器抖动把阶段钉成 failed 等人工点重试。
    let epoch = 0;
    let takeovers = 0;
    for (;;) {
      // ADR-015 P0：activity 包在独立 CancellationScope 里——cancelStage / abortPipeline 的
      // signal handler 通过 activeScope.cancel() 让在飞 activity 立刻收到取消（而不是等它跑完）。
      const scope = new CancellationScope();
      activeScope = scope;
      activeStageId = stageId;
      try {
        const steers = steerMessagesByStage.get(stageId) ?? [];
        const execCtx: StageContext = {
          ...ctx,
          ...(epoch > 0 ? { epoch } : {}),
          ...(steers.length > 0 ? { steerMessages: steers } : {}),
        };
        const returned = await scope.run(() => executeStageActivity(execCtx, cfg));
        // ADR-015 P2：steer 意图赢过刚返回的结果（与 D4 取消同语义）——丢弃并 epoch+1 重投。
        if (steerRestart.has(stageId)) {
          steerRestart.delete(stageId);
          epoch += 1;
          bumpAttemptEpoch(stageId, epoch);
          continue;
        }
        result = returned;
        break;
      } catch (err) {
        // ADR-015 P0：取消优先判定。cancelRequests / aborted 命中 = 真取消，优先于 steer。
        if (cancelRequests.has(stageId) || aborted !== undefined) {
          landCanceled(stageId);
          // 取消不进入自动回流（shouldAutoRework 是「失败可修复」语义，取消不是）。
          return;
        }
        // ADR-015 P2：steer 触发的取消 → 同一 attempt 内 epoch+1 重投（带 steerMessages）。
        if (steerRestart.has(stageId)) {
          steerRestart.delete(stageId);
          epoch += 1;
          bumpAttemptEpoch(stageId, epoch);
          continue;
        }
        // isCancellation 兜底整条 abort / workflow 级取消。
        if (isCancellation(err)) {
          landCanceled(stageId);
          return;
        }
        // ADR-016 D2：能否接管 = 错误可接管（非配置/协议类）× 未超 maxTakeovers × 预算没烧穿。
        // 判死依据是 Temporal heartbeat（activity 每 30s 发一次，heartbeatTimeout 90s），
        // 不是墙钟——执行体真死之后最多 90s 就会抛到这里。
        // 预算这一项是**防御性检查**：阶段级结算下，超预算的那一步会在主循环里先 abort，
        // 走不到这里；等 P2 有了运行中进度流（单阶段就能烧穿），它才会真正生效。
        const eligible =
          isTakeoverEligible(err) && takeovers < maxTakeovers && !budgetExceeded();
        if (!eligible) {
          // Activity 抛异常（infra 持续故障 / 已接管过）：阶段 failed（ACTIVITY_ERROR），
          // 显式 retry-stage 恢复（新 attempt，seq+1）。
          const current = stages[stageId];
          if (current !== undefined) {
            // 接管过仍失败：reason 里写清「已接管 N 次」，否则运维只看到同一个 infra 报错，
            // 会以为是没接管（ADR-016 D7/验收 #3）。
            const failErr =
              takeovers > 0
                ? new Error(`${errDetail(err)}（已接管 ${takeovers} 次仍失败）`)
                : err;
            const failed = failState(current, failErr);
            stages[stageId] = failed;
            endAttempt(stageId, 'failed', { failure: failed.failure, trigger: 'initial' });
          }
          return;
        }
        takeovers += 1;
        epoch += 1;
        bumpAttemptEpoch(stageId, epoch);
        // 接管留痕：attempt.epoch 是数据面（replay 后仍在），实时可见性（lifecycle 事件进
        // trace 流 / 看板按 epoch>0 切栏）归 P1c。
        continue;
      } finally {
        // 无论正常返回/取消/异常，都要解绑作用域，避免后续 cancel 打到已结束的阶段。
        if (activeStageId === stageId) {
          activeStageId = undefined;
          activeScope = undefined;
        }
      }
    }
    // ADR-015 P0 兜底：activity 可能正常返回但期间已收到取消（TRY_CANCEL 语义 / 执行体先跑完）。
    // 取消意图必须赢：丢弃这次结果，按取消落态。`aborted` 一并判——abortPipeline 不走
    // cancelRequests（它是一次性收口），但同样不能让刚跑完的结果覆盖掉取消落态。
    if (cancelRequests.has(stageId) || aborted !== undefined) {
      landCanceled(stageId);
      return;
    }
    // ADR-015 P1 预算结算：只结真实产出（取消/放弃不算）。阶段级结算意味着
    // 「单阶段比整条预算还贵」这种情况只能事后发现——P2 进度流才做运行中拦截。
    tokensSpent += result.metrics?.tokens ?? 0;
    // 暂停挂起：activity 运行期间收到 pauseStage → 结果暂不落态，等 resume。
    if (paused.has(stageId)) {
      await condition(() => !paused.has(stageId));
    }
    const current = stages[stageId];
    if (current !== undefined) {
      const needsHuman = shouldHumanGate(
        result.status,
        cfg.humanGate,
        stageId,
        hash32hex(`${workflowInfo().workflowId}:${stageId}`),
      );
      const next = nextStatus(current, result, needsHuman);
      // 产物落态：needs-review / done 携带本轮执行产物（对齐 flow-engine storeArtifacts →
      // machine.enterNeedsReview/complete 的语义）；failed/blocked 不覆盖（保持上一轮产物，
      // 状态机以 status 区分）。未携带产物 = 保持原 state.artifacts（空或历史）。
      // S2：gitRef（develop 等 git 产物阶段的 GitLab 分支引用）与 artifacts **独立落态**——
      // develop 改 git 产物模式后 artifacts=[] 但 gitRef 有值，不能因 artifacts.length>0
      // 门槛而丢 gitRef（否则看板/评审拿不到分支卡片）。
      // ADR-002 行动11：testCodeIntent（test-strategy 两拍第一拍粗筛意图）与 gitRef 同理独立
      // 落态 —— sidecar 只在 test-strategy SUCCESS 产出上声明该字段，落态仅当 result 携带
      // （result.testCodeIntent !== undefined）才写入，保持 StageState.testCodeIntent optional
      // （缺字段 = none 语义，存量/非 test-strategy 阶段零影响）。
      const landedOk = next.status === 'needs-review' || next.status === 'done';
      if (landedOk) {
        const withArtifacts =
          result.artifacts.length > 0 ? { ...next, artifacts: result.artifacts } : next;
        const withGitRef =
          result.gitRef !== undefined ? { ...withArtifacts, gitRef: result.gitRef } : withArtifacts;
        stages[stageId] =
          result.testCodeIntent !== undefined
            ? { ...withGitRef, testCodeIntent: result.testCodeIntent }
            : withGitRef;
      } else {
        stages[stageId] = next;
      }
      // 尝试日志：本轮执行按落态收口 —— done/failed/blocked/needs-review 都是本轮执行的结果
      // （needs-review = 产物已生成、等人工放行；approve 会把同一条 needs-review 收口为 done）。
      const landed = stages[stageId];
      if (
        landed.status === 'done' ||
        landed.status === 'failed' ||
        landed.status === 'blocked' ||
        landed.status === 'needs-review'
      ) {
        endAttempt(stageId, landed.status, {
          ...(landed.failure !== undefined ? { failure: landed.failure as StageAttempt['failure'] } : {}),
          ...(landed.gateReport !== undefined ? { gateReport: landed.gateReport } : {}),
        });
      }
    }
    // 小循环自动回流（#2）：failed/blocked 可重试 + 节点配置 rejectToStepKey + autoRework
    // → 自动回退重跑（受 maxRollbacks 防死循环，见 maybeAutoRework）。
    await maybeAutoRework(stageId);
  }

  /**
   * 小循环自动回流（#2）：失败/门禁阻断可重试 + 节点配置 rejectToStepKey → 自动
   * rollbackTo(rejectToStepKey) 复位「目标→当前」区间为初始态，调度循环随后从目标重跑。
   * 回退次数超过 maxRollbacks 时不再自动回退，阶段保持 failed/blocked **挂起人工**（防死循环）。
   * E1：CR 阶段打回（verdict=reject）**单独计数**（crRejectCounts），超 maxCrRejects 同样挂起人工
   * 不再自动回流（与 maxRollbacks 分开计数）。
   * E2：回退上限按**目标阶段**、CR 上限按 **CR 阶段自身** 经 reworkLimitsFor 解析（模板可配置）。
   */
  async function maybeAutoRework(stageId: string): Promise<void> {
    const state = stages[stageId];
    if (state === undefined) return;
    const node = nodes.get(stageId);
    const target = node?.rejectToStepKey;
    if (target === undefined || target === stageId) return;
    const count = (rollbackCounts.get(target) ?? 0) + 1;
    // E2：回退上限按目标阶段解析（reworkLimits[target] 覆盖 → 全局默认 maxRollbacks）。
    const limits = reworkLimitsFor(target, input.reworkLimits, defaultLimits);
    if (!shouldAutoRework(stageId, state, node, autoRework, count, limits.maxRollbacks)) return;
    // E1：CR 阶段打回单独计数（自动回流路径，verdict=reject 映射 retryable 失败）；
    // 超 maxCrRejects → 不再自动回流，当前阶段保持 failed/blocked **挂起人工**。
    if (isCrStage(node)) {
      const crLimits = reworkLimitsFor(stageId, input.reworkLimits, defaultLimits);
      const cr = nextCrRejectCount(crRejectCounts.get(stageId), crLimits.maxCrRejects);
      crRejectCounts.set(stageId, cr.count);
      if (cr.overLimit) return;
    }
    rollbackCounts.set(target, count);
    rollbackTo(stageId, target);
  }

  /**
   * 回退阶段点：重置「目标阶段 → 当前阶段」拓扑区间为初始态（mode:skip → skipped 终态），
   * 由调度循环从目标阶段重新驱动（对齐 orc-flow rollbackTo；workflow 内对非法目标静默防御
   * —— 不 fail workflow，区别于 orc-flow 抛 StateGuardError）。
   */
  function rollbackTo(fromStageId: string, targetStageId: string): void {
    const targetIdx = orderedStageIds.indexOf(targetStageId);
    const fromIdx = orderedStageIds.indexOf(fromStageId);
    if (targetIdx < 0 || fromIdx < 0 || targetIdx > fromIdx) return; // 非法回退目标：静默忽略
    const now = workflowNow();
    for (let i = targetIdx; i <= fromIdx; i += 1) {
      const stageId = orderedStageIds[i];
      if (stageId === undefined) continue;
      const node = nodes.get(stageId);
      if (node !== undefined) {
        stages[stageId] = createInitialState(node, now);
      }
    }
  }

  /** 挂起等待该阶段的人工决策；早到决策（pendingDecisions）优先消费。 */
  async function waitForDecision(stageId: string): Promise<void> {
    const early = pendingDecisions.get(stageId);
    if (early !== undefined) {
      pendingDecisions.delete(stageId);
      const cur = stages[stageId];
      if (cur?.status === 'needs-review') {
        // E1：早到 reject 决策同样走 CR 单独计数（防竞态绕过上限；与 Signal 路径一致）。
        if (early.decision === 'reject' && isCrStage(nodes.get(stageId))) {
          const limits = reworkLimitsFor(stageId, input.reworkLimits, defaultLimits);
          const cr = nextCrRejectCount(crRejectCounts.get(stageId), limits.maxCrRejects);
          crRejectCounts.set(stageId, cr.count);
          if (cr.overLimit) {
            stages[stageId] = crRejectLimitState(cur, limits.maxCrRejects);
            return; // 超限：不落态打回，保持 needs-review 挂起人工
          }
        }
        stages[stageId] = applyDecision(cur, early);
        finalizeAttempt(stageId, early.decision, early.comment);
        if (early.decision === 'reject' || early.decision === 'request-changes') {
          reentryTriggerByStage.set(stageId, early.decision);
        }
      }
      return;
    }
    await condition(() => decided.has(stageId));
    decided.delete(stageId);
  }

  /** 阶段配置：快照合并后的 StageConfig；缺失时兜底默认配置（gates 空、无 humanGate）。 */
  function resolveStageConfig(stageId: string): StageConfig {
    const cfg = snapshot.stageConfigs[stageId];
    if (cfg !== undefined) return cfg;
    return { templateRef: snapshot.templateRef, gates: [] };
  }

  /**
   * 组装 StageContext（上游 done 阶段产物作为 stageInputs；traceId = workflowId:stageId）。
   * ADR-002 行动11：test-strategy 两拍第一拍粗筛的 testCodeIntent 需透传给下游（test-case 等
   * 决定是否走 git 侧车）—— 扫描 dependsOn 上游 stage-state，取**首个**（dependsOn 声明序）
   * done 且 testCodeIntent !== undefined 的上游，其值填入返回 ctx 的 testCodeIntent 字段
   * （camelCase，与 StageContext 契约一致）；上游无/缺失 → 不填（sidecar 回落 env / 默认 none）。
   */
  function buildStageContext(stageId: string): StageContext {
    const stageInputs: StageContext['stageInputs'] = [];
    let upstreamTestCodeIntent: StageState['testCodeIntent'];
    for (const dep of nodes.get(stageId)?.dependsOn ?? []) {
      const upstream = stages[dep.nodeId];
      if (upstream?.status === 'done') {
        stageInputs.push(...upstream.artifacts);
        if (upstreamTestCodeIntent === undefined && upstream.testCodeIntent !== undefined) {
          upstreamTestCodeIntent = upstream.testCodeIntent;
        }
      }
    }
    // ADR-012 D2 / ADR-011 D3：本次执行身份 = (projectId, stageId, attempt) 确定性派生。
    // 同一 attempt 的 activity 重试拿到同一个 runId → workspace 幂等复用；换 attempt（重跑/
    // 打回重入）即换目录，不会再读到上一轮残留。attempt 取当前进行中的尝试序（openAttempt
    // 已先行开启，缺省 1）。
    const attempts = attemptsByStage.get(stageId) ?? [];
    const attempt = attempts.length > 0 ? attempts[attempts.length - 1]!.seq : 1;
    return {
      projectId,
      // TODO(seams): 模板 stageId 为自由字符串，而 StageContext.stageId 收窄为阶段库联合类型；
      // 与 orc-flow 同款 as 断言，集成阶段裁决是否放宽（见 packages/worker/REPORT.md）。
      stageId: stageId as StageContext['stageId'],
      runId: hash32hex(`${projectId}:${stageId}:${attempt}`),
      attempt,
      stageInputs,
      ...(upstreamTestCodeIntent !== undefined ? { testCodeIntent: upstreamTestCodeIntent } : {}),
      ...(input.agentProfiles?.[stageId] !== undefined
        ? { agentProfile: input.agentProfiles[stageId] }
        : {}),
      traceId: hash32hex(`${workflowInfo().workflowId}:${stageId}`),
    };
  }
}

/** 是否存在「调度循环可立即推进」的阶段（无进展挂起条件的谓词，确定性）。 */
function hasSchedulableWork(
  orderedStageIds: string[],
  stages: Readonly<Record<string, StageState>>,
  nodes: ReadonlyMap<string, StageNode>,
  paused: ReadonlySet<string>,
  gateManualStages: boolean,
): boolean {
  return orderedStageIds.some((stageId) => {
    const cur = stages[stageId];
    if (cur === undefined) return false;
    if (cur.status !== 'pending' && cur.status !== 'in-progress') return false;
    if (paused.has(stageId)) return false;
    if (cur.status === 'pending' && !isReady(stageId, stages, nodes).ready) return false;
    // 门控调度（阶段 2）：gateManualStages 开启时 manual 阶段不算可调度（等 transitionStage）。
    if (gateManualStages && isManualStage(nodes.get(stageId))) return false;
    return true;
  });
}
