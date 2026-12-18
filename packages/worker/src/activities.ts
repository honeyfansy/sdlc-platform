/**
 * activities.ts —— Temporal Activity 定义（ADR-001：Activity = 阶段执行单元）。
 *
 * 架构定位（接缝设计 v0.3 §四）：
 *  - Activity 承载全部 I/O：边车（ToolExecutor）+ 门禁（GateChain）+ 人工把关登记（HITL）。
 *  - **Activity 只出判定/登记，不写 StageState**（AT-3：状态机唯一写者 = workflow）。
 *    本文件返回 StageResult；状态转移由 workflow 经 workflow-logic 纯函数完成。
 *  - Activity 与 orc-* 无硬编码耦合：依赖全部经 `ActivityDeps` **构造器注入**
 *    （worker 启动时 `setActivityDeps`；测试注入内存 mock —— 不起真实边车/Temporal server）。
 *
 * 执行语义（与 orc-flow applyResult 对齐）：
 *  1. ToolExecutor.executeStage（边车 Conversation run）→ StageResult；工具侧 infra 抛错
 *     （HTTP 超时/网络抖动）向上穿透本 activity，由 workflow 侧 proxyActivities retry 自动重试
 *     （最大 3 次，见 workflows.ts / workflow-activity-proxy-options.ts）；
 *  2. GateChain.run（L1→L2→L3 责任链，gateReport 唯一汇聚点）；block → 返回 GATE_BLOCKED
 *     （与 FAILED 严格分离，QC-05；GATE_BLOCKED/FAILED 是**返回值**，不触发 activity 重试）；
 *  3. NEEDS_REVIEW 或 StageConfig.humanGate.enabled → HITLOrchestrator.requestHumanGate 登记
 *     （Temporal Signal 零资源挂起；pipeline.json 记 needs-review + prevStatus）。
 */
import type { StageConfig, StageContext, StageResult, TraceEvent } from '@dlc/contracts';
import { shouldRequestHumanGate } from '@dlc/contracts';
import type {
  ArtifactStore,
  GateChain,
  HITLOrchestrator,
  Observability,
  ToolExecutor,
} from '@dlc/contracts-internal';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { SidecarHttpError, SidecarProtocolError } from '@dlc/tool-client';

/**
 * 心跳上报间隔（ADR-016 P1a）。与 heartbeatTimeout（90s）的比值是判死灵敏度：
 * 30s 上报 / 90s 超时 = 连丢两次才判死，容忍短时 GC 停顿，同时保证 worker 被 OOM kill 后
 * 90s 内能被服务端发现（旧实现等 activity 30min 超时）。
 */
const HEARTBEAT_INTERVAL_MS = 30_000;

/** 供单测锁定「上报间隔必须显著小于 heartbeatTimeout（90s）」这条约束。 */
export { HEARTBEAT_INTERVAL_MS };

/**
 * 错误类型感知：瞬时故障（fetch 超时/网络抖动/上游 5xx）保留默认 retry（自动重试），
 * 配置/协议错误（边车 4xx、响应体非法）标 nonRetryable（重试无意义）。
 * 用 ApplicationFailure.create 保留原错误为 cause，workflow 侧 errDetail 可解包出具体原因。
 */
function toActivityError(err: unknown): Error {
  if (err instanceof SidecarHttpError && err.status < 500) {
    return ApplicationFailure.create({
      message: `边车配置错误 HTTP ${err.status}：${err.message}`,
      type: 'SidecarConfigError',
      nonRetryable: true,
      cause: err,
    });
  }
  if (err instanceof SidecarProtocolError) {
    return ApplicationFailure.create({
      message: `边车协议错误：${err.message}`,
      type: 'SidecarProtocolError',
      nonRetryable: true,
      cause: err,
    });
  }
  // 瞬时故障（TypeError: fetch failed / 5xx / 其它）→ 原样抛，走 proxyActivities 自动重试。
  return err instanceof Error ? err : new Error(String(err));
}

// ---------------------------------------------------------------------------
// 依赖注入（组合根/测试接线）
// ---------------------------------------------------------------------------

/** Activity 运行时依赖（全部为 contracts-internal 接口实例，构造器注入）。 */
export interface ActivityDeps {
  toolExecutor: ToolExecutor;
  gateChain: GateChain;
  hitlOrchestrator: HITLOrchestrator;
  artifactStore: ArtifactStore;
  observability: Observability;
  /**
   * 可选：promptRef 解析器（ADR-014 D3-1）：promptRef → 四段 promptPack。
   * workflow sandbox 不能做 I/O，解析放在 activity 里（组合根注入 @dlc/prompt-library 的
   * resolvePromptPack）；缺省且阶段配置了 promptRef → 配置错误（PromptConfigError，nonRetryable）。
   */
  resolvePromptPack?: (
    promptRef: string,
    stageId: string,
  ) => Promise<NonNullable<StageContext['promptPack']>>;
}

let deps: ActivityDeps | undefined;

/** worker 启动前注入真实依赖（组合根职责，见 worker.ts）；测试注入内存 mock。 */
export function setActivityDeps(d: ActivityDeps): void {
  deps = d;
}

/** 读取注入依赖（未注入时抛错 —— 防止误用未装配的 activity）。 */
export function getActivityDeps(): ActivityDeps {
  if (deps === undefined) {
    throw new Error('ActivityDeps 未注入：worker 启动前需调用 setActivityDeps()（见 worker.ts）');
  }
  return deps;
}

// ---------------------------------------------------------------------------
// Activity 实现
// ---------------------------------------------------------------------------

/**
 * 阶段执行单元：边车执行 → 门禁 → 人工把关登记 → 返回 StageResult（含 gateReport）。
 *
 * workflow 侧经 `proxyActivities` 调用（startToCloseTimeout 30m；activity 抛错由 retry 策略
 * 自动重试最大 3 次 —— 见 workflow-activity-proxy-options.ts）。
 */
export async function executeStageActivity(
  ctx: StageContext,
  cfg: StageConfig,
): Promise<StageResult> {
  const { toolExecutor, gateChain, hitlOrchestrator, observability, resolvePromptPack } =
    getActivityDeps();

  // ADR-014 D3-1：按 StageConfig.promptRef 解析 promptPack（team 模板 → 四段分段包）。
  // 未配置 promptRef 时零行为变化（侧车回落内置模板）；配置了却解析不到 → 配置错误不重试。
  let stageCtx: StageContext = ctx;
  const promptRef = cfg.promptRef;
  if (promptRef !== undefined && promptRef.trim() !== '') {
    if (resolvePromptPack === undefined) {
      throw ApplicationFailure.create({
        message: `阶段 ${ctx.stageId} 配置了 promptRef='${promptRef}'，但 activity 依赖未注入 resolvePromptPack`,
        type: 'PromptConfigError',
        nonRetryable: true,
      });
    }
    try {
      const promptPack = await resolvePromptPack(promptRef, ctx.stageId);
      stageCtx = { ...ctx, promptPack };
    } catch (err) {
      const cause = err instanceof Error ? err : new Error(String(err));
      throw ApplicationFailure.create({
        message: `阶段 ${ctx.stageId} 的 promptRef='${promptRef}' 解析失败: ${cause.message}`,
        type: 'PromptConfigError',
        nonRetryable: true,
        cause,
      });
    }
  }

  // 1) 边车执行（ToolExecutor，M-TOOL-01）。
  //    G-09 长任务心跳探活：**真心跳**（ADR-016 P1a）——activity 自称存活不算数，判死要靠
  //    Temporal 服务端：activity 内周期调 `activityContext.heartbeat(payload)`，超过
  //    heartbeatTimeout（见 workflow-activity-proxy-options.ts）没上报即判定执行体已死，
  //    服务端重投 activity（-> workflow catch -> 接管，epoch+1）。观测事件仍保留一份，
  //    用于 trace 里看到阶段起止。
  const heartbeatStartedAt = Date.now();
  // ADR-016 P1c：接管代（epoch>0）的到达就是「接管发生了」的实时信号。workflow sandbox
  // 不能直接发观测事件，由 activity 入口发 lifecycle/takeover；epoch 由 emit 从 ctx 透传，
  // metrics 看板按 epoch>0 单独切一栏。
  if ((ctx.epoch ?? 0) > 0) {
    await emit(observability, ctx, 'lifecycle', 'takeover', { epoch: ctx.epoch });
  }
  // ADR-015 P2：运行中人工插话随上下文到达 → 进 trace（lifecycle/steer，消息全文可审计）。
  if (ctx.steerMessages !== undefined && ctx.steerMessages.length > 0) {
    await emit(observability, ctx, 'lifecycle', 'steer', {
      epoch: ctx.epoch,
      steerMessages: ctx.steerMessages,
    });
  }
  await emit(observability, ctx, 'tool-call', 'heartbeat', { phase: 'start' });
  const activityContext = Context.current();
  // 30s 上报一次，heartbeatTimeout 90s 意味着连丢两次才判死——够容忍 GC/event loop 抖动，
  // 又能在 90s 内把「worker 被 OOM kill」暴露出来（旧实现要等 activity 30min 超时）。
  const heartbeatTimer: ReturnType<typeof setInterval> = setInterval(() => {
    try {
      activityContext.heartbeat({ stageId: ctx.stageId, epoch: ctx.epoch ?? 0 });
    } catch {
      // activity 已结束 / 已取消时 heartbeat 会抛，属正常收尾，忽略。
    }
  }, HEARTBEAT_INTERVAL_MS);
  // ADR-015 P0：workflow 取消这个 activity 时，同步通知边车停掉远端执行体。
  // 只做一次（用 fired 去重），且不 await —— 取消路径不能因为边车无响应而卡住。
  const cancellation = Context.current().cancellationSignal;
  let cancelNotified = false;
  const notifyCancel = (): void => {
    if (cancelNotified) return;
    cancelNotified = true;
    void toolExecutor.cancelStage?.(ctx).catch(() => undefined);
  };
  cancellation.addEventListener('abort', notifyCancel);
  let result: StageResult;
  try {
    // 取消信号透传：让 HTTP 请求能被真正 abort（否则 activity 只能等 30 分钟超时）。
    result = await toolExecutor.executeStage(stageCtx, cfg, { signal: cancellation });
  } catch (err) {
    // 瞬时故障保持可重试（proxyActivities 自动重试）；配置/协议错误标 nonRetryable。
    throw toActivityError(err);
  } finally {
    clearInterval(heartbeatTimer);
    cancellation.removeEventListener('abort', notifyCancel);
    await emit(observability, ctx, 'tool-call', 'heartbeat', {
      phase: 'end',
      metrics: { durationMs: Date.now() - heartbeatStartedAt },
    });
  }

  // 2) 产物门禁（L1/L2/L3，GateChain 唯一汇聚点；FAILED 不进门禁）。
  let gateReport = result.gateReport;
  if (result.status !== 'FAILED' && gateReport === undefined) {
    try {
      gateReport = await gateChain.run({
        projectId: ctx.projectId,
        stageId: ctx.stageId,
        stageConfig: cfg,
        stageContext: stageCtx,
        artifacts: result.artifacts,
        traceId: ctx.traceId,
      });
    } catch {
      // 门禁链路故障不阻断执行主流程（report-only 语义）；由 workflow 状态呈现。
      gateReport = { decision: 'flag', decidedBy: 'l1' };
    }
  }
  if (gateReport?.decision === 'block') {
    await emit(observability, ctx, 'gate', 'blocked', { decidedBy: gateReport.decidedBy });
    return { ...result, status: 'GATE_BLOCKED', gateReport };
  }

  // 3) 人工把关登记：按三档 tier 判定（契约#4 auto/conditional/boundary，WBS 4.3）。
  const needsHuman = shouldRequestHumanGate({
    resultStatus: result.status,
    humanGate: cfg.humanGate,
    stageId: ctx.stageId,
    traceId: ctx.traceId,
  });
  if (needsHuman) {
    const artifactId = result.artifacts[0]?.artifactId ?? `${ctx.projectId}:${ctx.stageId}`;
    try {
      await hitlOrchestrator.requestHumanGate({
        projectId: ctx.projectId,
        stageId: ctx.stageId,
        artifactId,
        reviewerRoles: cfg.humanGate?.reviewerRoles ?? [],
        reason: '阶段产物待人工确认',
        timeoutPolicy:
          cfg.humanGate?.timeoutPolicy ?? { after: 86_400, action: 'escalate' },
        blocking: cfg.humanGate?.blocking ?? false,
      });
    } catch {
      // 登记失败不阻断：workflow 仍按 needs-review 挂起，人工裁决以 Signal 到达为准。
    }
    await emit(observability, ctx, 'human-gate', 'needs-review', {
      blocking: cfg.humanGate?.blocking ?? false,
    });
    return { ...result, gateReport };
  }

  await emit(observability, ctx, 'stage-end', result.status.toLowerCase(), {
    artifactCount: result.artifacts.length,
  });
  return { ...result, gateReport };
}

/** 观测事件（异步旁路，不阻塞主流程；失败静默）。 */
async function emit(
  observability: Observability,
  ctx: StageContext,
  type: 'gate' | 'human-gate' | 'stage-end' | 'tool-call' | 'lifecycle',
  status: string,
  extra?: Record<string, unknown>,
): Promise<void> {
  try {
    const event: TraceEvent = {
      traceId: ctx.traceId,
      spanId: `${ctx.traceId}:${type}:${Date.now()}`,
      type,
      stageId: ctx.stageId,
      status,
      channel: 'orchestration',
      projectId: ctx.projectId,
      ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
      ...(ctx.attempt !== undefined ? { attempt: ctx.attempt } : {}),
      epoch: ctx.epoch ?? 0,
      timestamp: new Date().toISOString(),
      ...(extra as Partial<TraceEvent>),
    };
    await observability.emit(event);
  } catch {
    // 观测故障静默（Claim Check 语义：不因观测失败阻断主流程）。
  }
}
