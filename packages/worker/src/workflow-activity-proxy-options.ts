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
 *    重试」的语义 —— 暂停/恢复（pauseStage/resumeStage Signal）与取消在 **activity 完成后**由
 *    workflow 层处理（runStage 对 pause 的 condition 挂起），activity 执行本身不感知、不取消，
 *    因此不需要 CancelledFailure 等排除项。
 *
 * 参数（用户验收 #1）：
 *  - maximumAttempts = 3：最多 3 次（含首次），超限把最后一次抛错交给 workflow → failState
 *    （ACTIVITY_ERROR）挂起人工，防死循环；
 *  - initialInterval 30s → backoffCoefficient 2 → maximumInterval 5m：30s → 60s → 120s → …（封顶 5m）。
 */
export const executeStageActivityProxyOptions = {
  startToCloseTimeout: '30 minutes',
  retry: {
    maximumAttempts: 3,
    initialInterval: '30s',
    backoffCoefficient: 2,
    maximumInterval: '5m',
  },
} as const;
