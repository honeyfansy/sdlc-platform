/**
 * 单测锁定 executeStageActivity 的 proxyActivities 配置（workflow sandbox 内顶层 proxyActivities
 * 调用无法在普通 vitest 中 import，故配置抽到 workflow-activity-proxy-options.ts 纯数据模块）。
 *
 * 语义（infra 瞬时失败自动重试，用户验收 #1）：
 *  - maximumAttempts=3（含首次）——受次数上限约束，防死循环；超限抛错才落到 workflow failState；
 *  - initialInterval 30s × backoffCoefficient 2 → 60s …，封顶 maximumInterval 5m；
 *  - 不指定 nonRetryableErrorTypes：activity 抛错（边车 HTTP 超时/网络抖动）默认全部重试
 *    （executeStageActivity 无「抛错但不应重试」语义：暂停/取消在 activity 完成后由 workflow 层处理）。
 *  GATE_BLOCKED/FAILED 是返回值不走 activity retry（QC-05），由 auto-rework / retry-stage 语义覆盖。
 */
import { describe, expect, it } from 'vitest';
import { executeStageActivityProxyOptions } from '../src/workflow-activity-proxy-options.js';

describe('executeStageActivityProxyOptions（activity 抛错自动重试）', () => {
  it('retry：maximumAttempts=3（含首次），30s → 60s 退避，封顶 5m', () => {
    const retry = executeStageActivityProxyOptions.retry;
    expect(retry).toBeDefined();
    expect(retry?.maximumAttempts).toBe(3);
    expect(retry?.initialInterval).toBe('30s');
    expect(retry?.backoffCoefficient).toBe(2);
    expect(retry?.maximumInterval).toBe('5m');
    // 无排除类型：activity 抛错（infra 瞬时故障）一律自动重试
    expect(retry).not.toHaveProperty('nonRetryableErrorTypes');
  });

  it('startToCloseTimeout 保持 30 分钟（单次 attempt 上限；不设整体 scheduleToCloseTimeout）', () => {
    expect(executeStageActivityProxyOptions.startToCloseTimeout).toBe('30 minutes');
    expect(executeStageActivityProxyOptions).not.toHaveProperty('scheduleToCloseTimeout');
  });
});
