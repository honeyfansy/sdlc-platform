/**
 * ADR-016 D2/D4：接管判定的纯函数与被心跳参数的静态约束（无需 Temporal server）。
 *
 * 这里锁的是「什么错误值得换执行体」与「心跳间隔必须显著小于超时」两条规则——
 * 它们错了不会让测试红，只会让线上恢复失效，所以单独钉住。
 */
import { describe, expect, it } from 'vitest';
import { isTakeoverEligible } from '../src/workflow-logic.js';
import { HEARTBEAT_INTERVAL_MS } from '../src/activities.js';
import { executeStageActivityProxyOptions } from '../src/workflow-activity-proxy-options.js';

describe('ADR-016 接管判定', () => {
  it('配置类/协议类错误不可接管（换执行体也是同一个错）', () => {
    expect(isTakeoverEligible({ cause: { type: 'SidecarConfigError' } })).toBe(false);
    expect(isTakeoverEligible({ cause: { type: 'SidecarProtocolError' } })).toBe(false);
  });

  it('基础设施类错误可接管（执行体死亡 / 超时 / 网络）', () => {
    expect(isTakeoverEligible({ cause: { type: 'TimeoutFailure' } })).toBe(true);
    expect(isTakeoverEligible({ cause: { type: 'StageExecutionLost' } })).toBe(true);
    expect(isTakeoverEligible(new Error('fetch failed'))).toBe(true);
  });

  it('无法判型时偏向接管：多救一次比误判成人工返工便宜', () => {
    expect(isTakeoverEligible(undefined)).toBe(true);
    expect(isTakeoverEligible(null)).toBe(true);
    expect(isTakeoverEligible({ cause: null })).toBe(true);
    expect(isTakeoverEligible({ cause: { type: 42 } })).toBe(true);
  });
});

describe('ADR-016 心跳参数', () => {
  it('heartbeatTimeout 是 90s，且至少容纳两次上报（否则活着的 activity 会被误判死）', () => {
    const timeout = executeStageActivityProxyOptions.heartbeatTimeout;
    expect(timeout).toBe('90 seconds');
    expect(90_000).toBeGreaterThanOrEqual(HEARTBEAT_INTERVAL_MS * 2);
  });

  it('startToCloseTimeout 仍远大于 heartbeatTimeout：心跳判死，30min 只兜整段上限', () => {
    expect(executeStageActivityProxyOptions.startToCloseTimeout).toBe('30 minutes');
  });
});