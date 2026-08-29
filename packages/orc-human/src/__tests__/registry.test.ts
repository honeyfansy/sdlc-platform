/**
 * HumanGatePendingRegistry 单测（内存队列：enqueue/list/peek/get + resolve/计数 + 幂等）。
 */
import { describe, expect, it } from 'vitest';
import type { HumanGateRequest } from '@dlc/contracts-internal';
import { HumanGatePendingRegistry, pendingGateKey } from '../registry.js';

function makeRequest(overrides: Partial<HumanGateRequest> = {}): HumanGateRequest {
  return {
    projectId: 'p1',
    stageId: 'dev-verify',
    artifactId: 'a1',
    reviewerRoles: ['qa'],
    reason: '需要人工确认',
    timeoutPolicy: { after: 3600_000, action: 'escalate' },
    blocking: false,
    ...overrides,
  };
}

describe('HumanGatePendingRegistry', () => {
  it('enqueue 登记并生成唯一 key（projectId::stageId::artifactId）', () => {
    const registry = new HumanGatePendingRegistry();
    const entry = registry.enqueue(makeRequest(), 1_700_000_000_000);

    expect(entry.key).toBe('p1::dev-verify::a1');
    expect(entry.resolution).toBe('pending');
    expect(entry.createdAt).toBe(1_700_000_000_000);
    expect(entry.request.stageId).toBe('dev-verify');
    expect(registry.pendingCount).toBe(1);
    expect(registry.total).toBe(1);
  });

  it('enqueue 幂等：同 key 重复登记返回原条目，不堆积', () => {
    const registry = new HumanGatePendingRegistry();
    const first = registry.enqueue(makeRequest());
    const second = registry.enqueue(makeRequest({ reason: '再次触发' }));

    expect(second).toBe(first);
    expect(registry.pendingCount).toBe(1);
    expect(registry.total).toBe(1);
    expect(registry.list()).toHaveLength(1);
  });

  it('list 按 FIFO 入队顺序返回全部条目（含已决）', () => {
    const registry = new HumanGatePendingRegistry();
    registry.enqueue(makeRequest({ stageId: 'dev-verify', artifactId: 'a1' }), 1);
    registry.enqueue(makeRequest({ stageId: 'doc-archive', artifactId: 'a2' }), 2);
    registry.enqueue(makeRequest({ stageId: 'test-case-review', artifactId: 'a3' }), 3);

    expect(registry.list().map((e) => e.key)).toEqual([
      'p1::dev-verify::a1',
      'p1::doc-archive::a2',
      'p1::test-case-review::a3',
    ]);
  });

  it('peek 返回最早挂起且未决的条目；跳过已 resolved', () => {
    const registry = new HumanGatePendingRegistry();
    registry.enqueue(makeRequest({ stageId: 'dev-verify', artifactId: 'a1' }), 1);
    registry.enqueue(makeRequest({ stageId: 'doc-archive', artifactId: 'a2' }), 2);

    expect(registry.peek()?.key).toBe('p1::dev-verify::a1');

    registry.resolve('p1::dev-verify::a1');
    expect(registry.peek()?.key).toBe('p1::doc-archive::a2');
  });

  it('peek 空队返回 undefined', () => {
    const registry = new HumanGatePendingRegistry();
    expect(registry.peek()).toBeUndefined();
  });

  it('get 按 key / getByRequest 取条目；未知返回 undefined', () => {
    const registry = new HumanGatePendingRegistry();
    const entry = registry.enqueue(makeRequest());

    expect(registry.get('p1::dev-verify::a1')).toBe(entry);
    expect(registry.get('nope')).toBeUndefined();
    expect(registry.getByRequest('p1', 'dev-verify', 'a1')).toBe(entry);
    expect(registry.getByRequest('p1', 'dev-verify', 'missing')).toBeUndefined();
  });

  it('resolve 标记已决并记 resolvedAt；幂等；未知 key 返回 undefined', () => {
    const registry = new HumanGatePendingRegistry();
    registry.enqueue(makeRequest(), 100);

    const resolved = registry.resolve('p1::dev-verify::a1', 200);
    expect(resolved?.resolution).toBe('resolved');
    expect(resolved?.resolvedAt).toBe(200);
    expect(registry.pendingCount).toBe(0);
    expect(registry.total).toBe(1);

    // 再次 resolve 幂等
    expect(registry.resolve('p1::dev-verify::a1')?.resolution).toBe('resolved');
    // 未知 key
    expect(registry.resolve('unknown::key')).toBeUndefined();
  });

  it('clear 清空登记簿', () => {
    const registry = new HumanGatePendingRegistry();
    registry.enqueue(makeRequest());
    registry.clear();
    expect(registry.total).toBe(0);
    expect(registry.pendingCount).toBe(0);
    expect(registry.peek()).toBeUndefined();
  });

  it('pendingGateKey 组成唯一键', () => {
    expect(pendingGateKey('p', 's', 'a')).toBe('p::s::a');
    expect(pendingGateKey('p', 's', 'a')).not.toBe(pendingGateKey('p', 's', 'b'));
  });
});
