/**
 * workflow-activity-proxy-options.ts —— executeStageActivity 的 proxyActivities 配置（纯数据）。
 *
 * 独立成文件的原因：workflows.ts 在 Temporal workflow sandbox 内执行，模块顶层会立即调用
 * `proxyActivities()`（脱离 workflow 上下文会抛错），普通 vitest 单测无法直接 import workflows.ts；
 * 把**纯数据配置**抽到本文件（零 Temporal API / 零 I/O / 零随机，确定性），供 workflows.ts 在
 * sandbox 内消费，同时让单测能锁定「activity 抛错自动重试」语义的配置参数。
 *
 * 重试语义（第 2 类失败 —— infra 瞬时故障自动重试，与 QC-05 门禁/打回分离）：
 *  - Temporal activity retry 只作用于 activity **抛错**（如边车 HTTP 超时 / 网络抖动等 infra
 *    故障 —— tool-client 层 SidecarHttpError / SidecarProtocolError / AbortController abort
 *    向上穿透 executeStageActivity）；这类失败此前停在 failed 等人工点「重试」，现在自动重跑
 *    同一次 activity，且受 maximumAttempts 上限约束（防死循环）。
 *  - GATE_BLOCKED / FAILED 是**返回值**不是抛错 → 不会触发 activity 重试（符合预期：门禁打回 /
 *    CR verdict=reject 打回仍走显式 retry-stage Signal 或 autoRework 回流路径，见 workflows.ts
 *    maybeAutoRework —— 二者语义不变，QC-05）。
 *  - 不指定 nonRetryableErrorTypes（默认重试所有抛错）：当前 executeStageActivity 的全部抛错源
 *    是工具侧 infra 故障（依赖注入缺失属装配错误，应在 worker 启动时暴露）；不存在「抛错但不应
 *    重试」的语义。
 *  - **ADR-015 P0 起，activity 会被取消**：cancelStage / abortPipeline 通过 CancellationScope
 *    取消在飞 activity，activity 把 Temporal cancellationSignal 透传给 HTTP 请求（见
 *    activities.ts / tool-client），因此需要 `cancellationType: 'WAIT_CANCELLATION_COMPLETED'`
 *    —— 等 activity 确认取消（HTTP 请求被 abort）再让 workflow 落态，避免「阶段已记为取消、
 *    远端其实还在跑」。取消不是失败，Temporal 不会对 CancelledFailure 走 retry 策略。
 *
 * 参数（用户验收 #1）：
 *  - maximumAttempts = 3：最多 3 次（含首次），超限把最后一次抛错交给 workflow → failState
 *    （ACTIVITY_ERROR）挂起人工，防死循环；
 *  - initialInterval 30s → backoffCoefficient 2 → maximumInterval 5m：30s → 60s → 120s → …（封顶 5m）。
 */
export const executeStageActivityProxyOptions = {
  startToCloseTimeout: '30 minutes',
  // ADR-016 P1a：真心跳判死。activity 每 30s 上报一次（activities.ts HEARTBEAT_INTERVAL_MS），
  // 90s 未上报 = 执行体已死（worker 被 OOM kill / 容器消失 / event loop 卡死）→ 服务端重投，
  // workflow 侧走接管（epoch+1）而不是等 30min startToCloseTimeout 后落 failed。
  // 必须与 activities.ts 的上报间隔配套改：超时 < 2×间隔会误判活着的 activity。
  heartbeatTimeout: '90 seconds',
  // ADR-015 P0：取消要「停干净」——等 activity 确认（HTTP abort）再让 workflow 落态。
  cancellationType: 'WAIT_CANCELLATION_COMPLETED',
  retry: {
    maximumAttempts: 3,
    initialInterval: '30s',
    backoffCoefficient: 2,
    maximumInterval: '5m',
  },
} as const;
