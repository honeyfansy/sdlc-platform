/**
 * 纯函数单测：buildHumanGateRequest（blocking 节点语义默认 / reviewerRoles 透传）、
 * interpretDecision（approve/reject/request-changes 分支 + requestId 幂等）、
 * evaluateTimeout（三态 + 未到阈值）。
 */
import { describe, expect, it } from 'vitest';
import { isValidRequestId } from '@dlc/contracts';
import type { HumanGateConfig, HumanGateDecision } from '@dlc/contracts';
import type { HumanGateRequest } from '@dlc/contracts-internal';
import {
  DEFAULT_HUMAN_GATE_TIMEOUT_AFTER_MS,
  DEFAULT_HUMAN_GATE_TIMEOUT_ACTION,
  buildEnvelopeRequestId,
  buildHumanGateRequest,
  evaluateTimeout,
  interpretDecision,
  semanticBlockingDefault,
} from '../pure.js';

// ---------------------------------------------------------------------------
// buildHumanGateRequest —— blocking 默认按节点语义
// ---------------------------------------------------------------------------

describe('buildHumanGateRequest', () => {
  const baseConfig: HumanGateConfig = { enabled: true };

  it('test-case-review 节点默认 blocking=true（阻断式打回循环，§2.1a 例外）', () => {
    const req = buildHumanGateRequest('p1', 'test-case-review', 'tc-1', baseConfig, '用例必须人工 review');
    expect(req.blocking).toBe(true);
    expect(req.stageId).toBe('test-case-review');
    expect(req.projectId).toBe('p1');
    expect(req.artifactId).toBe('tc-1');
    expect(req.reason).toBe('用例必须人工 review');
  });

  it('dev-verify 节点默认 blocking=false（非阻断仅标记，F-503 宽松默认）', () => {
    const req = buildHumanGateRequest('p1', 'dev-verify', 'dev-1', baseConfig, 'dev→test 人工验证');
    expect(req.blocking).toBe(false);
  });

  it('doc-archive 节点默认 blocking=false', () => {
    const req = buildHumanGateRequest('p1', 'doc-archive', 'doc-1', baseConfig, '文档归档确认');
    expect(req.blocking).toBe(false);
  });

  it('未知节点默认 blocking=false（宽松兜底）', () => {
    const req = buildHumanGateRequest('p1', 'some-stage', 'x-1', baseConfig, '未知节点');
    expect(req.blocking).toBe(false);
  });

  it('配置显式 blocking 覆盖节点语义默认（可配置为严格档）', () => {
    // dev-verify 默认 false，配置显式 true → 阻断
    const strict = buildHumanGateRequest('p1', 'dev-verify', 'dev-1', { ...baseConfig, blocking: true }, 'r');
    expect(strict.blocking).toBe(true);
    // test-case-review 默认 true，配置显式 false → 宽松
    const loose = buildHumanGateRequest('p1', 'test-case-review', 'tc-1', { ...baseConfig, blocking: false }, 'r');
    expect(loose.blocking).toBe(false);
  });

  it('semanticBlockingDefault 原子语义', () => {
    expect(semanticBlockingDefault('test-case-review')).toBe(true);
    expect(semanticBlockingDefault('dev-verify')).toBe(false);
    expect(semanticBlockingDefault('doc-archive')).toBe(false);
    expect(semanticBlockingDefault('unknown')).toBe(false);
  });

  it('reviewerRoles 透传：配置的角色原样进入请求', () => {
    const req = buildHumanGateRequest(
      'p1',
      'test-case-review',
      'tc-1',
      { enabled: true, reviewerRoles: ['qa-lead', 'tester'] },
      'r',
    );
    expect(req.reviewerRoles).toEqual(['qa-lead', 'tester']);
  });

  it('reviewerRoles 未配置 → 空数组（不做角色虚构）', () => {
    const req = buildHumanGateRequest('p1', 'dev-verify', 'dev-1', { enabled: true }, 'r');
    expect(req.reviewerRoles).toEqual([]);
  });

  it('timeoutPolicy 透传：配置策略原样进入请求', () => {
    const req = buildHumanGateRequest(
      'p1',
      'test-case-review',
      'tc-1',
      { enabled: true, timeoutPolicy: { after: 5_000, action: 'auto-pass' } },
      'r',
    );
    expect(req.timeoutPolicy).toEqual({ after: 5_000, action: 'auto-pass' });
  });

  it('timeoutPolicy 未配置 → 默认（24h + escalate 升级，不自动放行/阻断）', () => {
    const req = buildHumanGateRequest('p1', 'dev-verify', 'dev-1', { enabled: true }, 'r');
    expect(req.timeoutPolicy).toEqual({
      after: DEFAULT_HUMAN_GATE_TIMEOUT_AFTER_MS,
      action: DEFAULT_HUMAN_GATE_TIMEOUT_ACTION,
    });
  });

  it('reason 缺省 → 默认文案（{前缀}：{stageId}）', () => {
    const req = buildHumanGateRequest('p1', 'dev-verify', 'dev-1', { enabled: true });
    expect(req.reason).toBe('人工把关：dev-verify');
  });
});

// ---------------------------------------------------------------------------
// interpretDecision —— 命令模式封装 + 决策解释
// ---------------------------------------------------------------------------

describe('interpretDecision', () => {
  const request: HumanGateRequest = {
    projectId: 'p1',
    stageId: 'test-case-review',
    artifactId: 'tc-1',
    reviewerRoles: ['qa'],
    reason: '用例 review',
    timeoutPolicy: { after: 3600_000, action: 'escalate' },
    blocking: true,
  };

  function decision(overrides: Partial<HumanGateDecision> = {}): HumanGateDecision {
    return {
      decision: 'approve',
      reviewer: 'alice',
      comment: 'ok',
      timestamp: '2025-01-01T00:00:00.000Z',
      ...overrides,
    };
  }

  it('approve → 命令 action=approve，loopback=false（放行），解释含"放行"', () => {
    const result = interpretDecision({ request, decision: decision(), traceId: 'trace-1' });
    expect(result.envelope.action).toBe('approve');
    expect(result.loopback).toBe(false);
    expect(result.explanation).toContain('放行');
    expect(result.explanation).toContain('test-case-review');
  });

  it('reject → 命令 action=reject，loopback=true（打回循环），解释含"打回"', () => {
    const result = interpretDecision({
      request,
      decision: decision({ decision: 'reject', comment: '不符合验收标准' }),
      traceId: 'trace-1',
    });
    expect(result.envelope.action).toBe('reject');
    expect(result.loopback).toBe(true);
    expect(result.explanation).toContain('打回');
    expect(result.explanation).toContain('不符合验收标准');
  });

  it('request-changes → 命令 action=request-changes，loopback=true（打回循环）', () => {
    const result = interpretDecision({
      request,
      decision: decision({ decision: 'request-changes', comment: '补充边界用例' }),
      traceId: 'trace-1',
    });
    expect(result.envelope.action).toBe('request-changes');
    expect(result.loopback).toBe(true);
  });

  it('信封字段完整：requestId/traceId/projectId/stageId/actor/timestamp/payload', () => {
    const result = interpretDecision({
      request,
      decision: decision({ decision: 'reject', reviewer: 'bob', comment: '重写' }),
      traceId: 'trace-42',
    });
    const { envelope } = result;
    expect(envelope.requestId).toMatch(/^[a-f0-9]{32}$/);
    expect(isValidRequestId(envelope.requestId)).toBe(true);
    expect(envelope.traceId).toBe('trace-42');
    expect(envelope.projectId).toBe('p1');
    expect(envelope.stageId).toBe('test-case-review');
    expect(envelope.actor).toBe('bob');
    expect(envelope.timestamp).toBe('2025-01-01T00:00:00.000Z');
    expect(envelope.payload).toMatchObject({
      artifactId: 'tc-1',
      reviewer: 'bob',
      comment: '重写',
      reason: '用例 review',
    });
  });

  it('requestId 幂等：同内容决策（不同 timestamp）→ 同 requestId；内容变化 → requestId 变化', () => {
    const base = {
      projectId: 'p1',
      stageId: 'test-case-review',
      action: 'reject' as const,
      reviewer: 'alice',
      comment: 'same comment',
    };
    const r1 = buildEnvelopeRequestId(base);
    const r2 = buildEnvelopeRequestId(base);
    expect(r1).toBe(r2);

    const r3 = buildEnvelopeRequestId({ ...base, comment: 'different comment' });
    expect(r3).not.toBe(r1);

    // timestamp 不参与哈希（FR-01 定案：requestId 不含 timestamp）
    const viaA = interpretDecision({ request, decision: decision({ decision: 'reject', comment: 'c' }), traceId: 't1' });
    const viaB = interpretDecision({
      request,
      decision: decision({ decision: 'reject', comment: 'c', timestamp: '2025-02-02T00:00:00.000Z' }),
      traceId: 't2',
    });
    expect(viaA.envelope.requestId).toBe(viaB.envelope.requestId);
  });
});

// ---------------------------------------------------------------------------
// evaluateTimeout —— 三态 + 未到阈值
// ---------------------------------------------------------------------------

describe('evaluateTimeout', () => {
  it('未到阈值 → null（无动作）', () => {
    expect(evaluateTimeout({ after: 1_000, action: 'escalate' }, 0)).toBeNull();
    expect(evaluateTimeout({ after: 1_000, action: 'escalate' }, 999)).toBeNull();
  });

  it('到阈值（nowMs === after）→ 返回策略动作', () => {
    expect(evaluateTimeout({ after: 1_000, action: 'escalate' }, 1_000)).toBe('escalate');
  });

  it('超过阈值 → escalate', () => {
    expect(evaluateTimeout({ after: 1_000, action: 'escalate' }, 5_000)).toBe('escalate');
  });

  it('超过阈值 → auto-pass', () => {
    expect(evaluateTimeout({ after: 2_000, action: 'auto-pass' }, 2_001)).toBe('auto-pass');
  });

  it('超过阈值 → auto-block', () => {
    expect(evaluateTimeout({ after: 3_000, action: 'auto-block' }, 9_999)).toBe('auto-block');
  });

  it('after=0 恒超时（schema minimum: 0 边界）', () => {
    expect(evaluateTimeout({ after: 0, action: 'auto-block' }, 0)).toBe('auto-block');
    expect(evaluateTimeout({ after: 0, action: 'auto-block' }, 1)).toBe('auto-block');
  });
});
