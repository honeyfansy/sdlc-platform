/**
 * StageStateMachine 单测：7 态转移 + prevStatus 恢复（approve→done、打回→in-progress、skip→skipped）。
 * 状态机是 StageState.status 唯一写者（AT-3）——非法转移一律抛 StateGuardError。
 */
import { describe, expect, it } from 'vitest';
import type { StageState } from '@dlc/contracts';
import { StageStateMachine, STAGE_STATUSES, bumpVersion, compareVersions } from '../src/state-machine.js';
import { StateGuardError } from '../src/errors.js';

const NOW = '2026-01-01T00:00:00.000Z';
const machine = new StageStateMachine();

function base(overrides: Partial<StageState> = {}): StageState {
  return {
    status: 'in-progress',
    mode: 'ai',
    artifacts: [],
    updatedAt: NOW,
    ...overrides,
  };
}

describe('StageStateMachine 基础转移', () => {
  it('7 态全集', () => {
    expect(STAGE_STATUSES).toEqual([
      'pending',
      'in-progress',
      'needs-review',
      'done',
      'blocked',
      'failed',
      'skipped',
    ]);
  });

  it('createInitial：默认 pending；mode:skip 直接 skipped', () => {
    const pending = machine.createInitial({ stageId: 'develop', libraryRef: 'develop' }, NOW);
    expect(pending.status).toBe('pending');
    const skipped = machine.createInitial(
      { stageId: 'test-strategy', libraryRef: 'test-strategy', mode: 'skip' },
      NOW,
    );
    expect(skipped.status).toBe('skipped');
  });

  it('start: pending → in-progress', () => {
    const next = machine.start(base({ status: 'pending' }), NOW);
    expect(next.status).toBe('in-progress');
  });

  it('complete: in-progress → done', () => {
    const next = machine.complete(base(), NOW);
    expect(next.status).toBe('done');
  });

  it('fail/block: in-progress → failed/blocked（保留 failure 记录）', () => {
    const failed = machine.fail(base(), { code: 'E1', reason: 'r', retryable: true }, NOW);
    expect(failed.status).toBe('failed');
    expect(failed.failure?.code).toBe('E1');

    const blocked = machine.block(base(), { code: 'L1_BLOCKED', reason: 'x', retryable: true }, NOW);
    expect(blocked.status).toBe('blocked');
    expect(blocked.failure?.code).toBe('L1_BLOCKED');
  });

  it('skip: 非终态 → skipped 终态', () => {
    expect(machine.skip(base(), NOW).status).toBe('skipped');
    expect(machine.skip(base({ status: 'pending' }), NOW).status).toBe('skipped');
    expect(machine.skip(base({ status: 'needs-review', prevStatus: 'in-progress' }), NOW).status).toBe(
      'skipped',
    );
  });
});

describe('StageStateMachine 人工节点语义（契约#4）', () => {
  it('enterNeedsReview：记录 prevStatus=in-progress', () => {
    const next = machine.enterNeedsReview(base(), NOW);
    expect(next.status).toBe('needs-review');
    expect(next.prevStatus).toBe('in-progress');
  });

  it('approve：needs-review → done（恢复 prevStatus 完成态），prevStatus 清空', () => {
    const next = machine.approve(machine.enterNeedsReview(base(), NOW), NOW);
    expect(next.status).toBe('done');
    expect(next.prevStatus).toBeUndefined();
  });

  it('request-changes：needs-review → in-progress（attempts+1、保留最近 failure、版本递增）', () => {
    const reviewed = machine.enterNeedsReview(
      base({
        artifacts: [
          {
            artifactId: 'develop:primary',
            type: 'code',
            stage: 'develop',
            version: 'v1',
            uri: 'mock://a',
            checksum: 'sha256:1',
            metaHeader: { type: 'code', stage: 'develop', generated_at: NOW, contractVersion: 'v1', based_on: {} },
          },
        ],
      }),
      NOW,
    );
    const returned = machine.requestChanges(reviewed, '用例粒度不足', NOW);
    expect(returned.status).toBe('in-progress');
    expect(returned.prevStatus).toBeUndefined();
    expect(returned.failure?.attempts).toBe(1);
    expect(returned.failure?.retryable).toBe(true);
    expect(returned.failure?.reason).toBe('用例粒度不足');
    expect(returned.artifacts[0]?.version).toBe('v2'); // 版本递增：上轮输出作废
  });

  it('request-changes 再次打回：attempts 递增到 2，保留最近 failure', () => {
    const first = machine.requestChanges(machine.enterNeedsReview(base(), NOW), 'c1', NOW);
    const second = machine.requestChanges(machine.enterNeedsReview(first, NOW), 'c2', NOW);
    expect(second.status).toBe('in-progress');
    expect(second.failure?.attempts).toBe(2);
    expect(second.failure?.reason).toBe('c2'); // 保留最近一次打回原因
  });

  it('reject：同 request-changes（默认 code REJECTED）', () => {
    const rejected = machine.reject(machine.enterNeedsReview(base(), NOW), '不符合验收标准', NOW);
    expect(rejected.status).toBe('in-progress');
    expect(rejected.failure?.code).toBe('REJECTED');
    expect(rejected.failure?.attempts).toBe(1);
  });

  it('retry：failed/blocked → in-progress（attempts+1、保留 failure）', () => {
    const failed = machine.fail(base(), { code: 'E1', reason: 'r', retryable: true }, NOW);
    const retried = machine.retry(failed, '改后重试', NOW);
    expect(retried.status).toBe('in-progress');
    expect(retried.failure?.attempts).toBe(2);
    expect(retried.failure?.code).toBe('E1');
    expect(retried.failure?.reason).toBe('改后重试');

    const blocked = machine.block(base(), { code: 'GATE_BLOCKED', reason: 'g', retryable: true }, NOW);
    expect(machine.retry(blocked, undefined, NOW).status).toBe('in-progress');
  });

  it('approve 前 failure 不被清空（打回循环证据留存）', () => {
    // 打回一次 → in-progress(attempts=1) → 再次进入人工节点 → approve
    const returned = machine.requestChanges(machine.enterNeedsReview(base(), NOW), 'r', NOW);
    const reviewed = machine.enterNeedsReview(returned, NOW);
    expect(reviewed.prevStatus).toBe('in-progress');
    const approved = machine.approve(reviewed, NOW);
    expect(approved.status).toBe('done');
    expect(approved.failure?.attempts).toBe(1);
  });
});

describe('StageStateMachine 非法转移守卫', () => {
  it('approve 仅允许 needs-review', () => {
    expect(() => machine.approve(base(), NOW)).toThrow(StateGuardError);
    expect(() => machine.approve(base({ status: 'done' }), NOW)).toThrow(StateGuardError);
  });

  it('request-changes/reject 仅允许 needs-review', () => {
    expect(() => machine.requestChanges(base(), undefined, NOW)).toThrow(StateGuardError);
    expect(() => machine.reject(base(), undefined, NOW)).toThrow(StateGuardError);
  });

  it('start 仅允许 pending；complete/fail/block 仅允许 in-progress', () => {
    expect(() => machine.start(base(), NOW)).toThrow(StateGuardError);
    expect(() => machine.complete(base({ status: 'pending' }), NOW)).toThrow(StateGuardError);
    expect(() => machine.fail(base({ status: 'pending' }), { code: 'x', reason: 'r', retryable: true }, NOW)).toThrow(
      StateGuardError,
    );
    expect(() => machine.block(base({ status: 'done' }), { code: 'x', reason: 'r', retryable: true }, NOW)).toThrow(
      StateGuardError,
    );
  });

  it('enterNeedsReview 仅允许 in-progress', () => {
    expect(() => machine.enterNeedsReview(base({ status: 'pending' }), NOW)).toThrow(StateGuardError);
  });

  it('终态不可再转移（done/skipped 上任何转移拒绝）', () => {
    const skipped = machine.skip(base(), NOW);
    expect(() => machine.skip(skipped, NOW)).toThrow(StateGuardError);
    expect(() => machine.complete(base({ status: 'done' }), NOW)).toThrow(StateGuardError);
    expect(() => machine.skip(base({ status: 'done' }), NOW)).toThrow(StateGuardError);
  });

  it('retry 仅允许 failed/blocked', () => {
    expect(() => machine.retry(base(), undefined, NOW)).toThrow(StateGuardError);
    expect(() => machine.retry(base({ status: 'needs-review' }), undefined, NOW)).toThrow(
      StateGuardError,
    );
  });
});

describe('版本工具', () => {
  it('bumpVersion: v1→v2, v3.2→v3.3, 无数字→追加 .1', () => {
    expect(bumpVersion('v1')).toBe('v2');
    expect(bumpVersion('v3.2')).toBe('v3.3');
    expect(bumpVersion('abc')).toBe('abc.1');
  });

  it('compareVersions: v1 < v2 < v10', () => {
    expect(compareVersions('v1', 'v2')).toBeLessThan(0);
    expect(compareVersions('v10', 'v2')).toBeGreaterThan(0);
    expect(compareVersions('v2', 'v2')).toBe(0);
  });
});
