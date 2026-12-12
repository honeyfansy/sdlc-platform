/**
 * run 存活检测（ADR-012 D5）：progress 心跳即心跳，判死看 seq 停滞而非墙钟
 */
import { describe, expect, it } from 'vitest';
import type { TraceEvent } from '@dlc/contracts';
import { DEFAULT_STALL_AFTER_MS, assessLiveness, isHeartbeat } from '../src/index.js';

const T0 = Date.parse('2026-12-12T10:00:00.000Z');

function ev(over: Partial<TraceEvent> & { spanId: string }): TraceEvent {
  return { traceId: 'tr-1', type: 'progress', timestamp: new Date(T0).toISOString(), ...over };
}

describe('assessLiveness', () => {
  it('无带 seq 事件 → unknown（不误判死亡）', () => {
    const report = assessLiveness([ev({ spanId: 's1', type: 'stage-start', seq: undefined })], {
      now: T0 + 10 * 60_000,
    });
    expect(report.verdict).toBe('unknown');
    expect(report.lastSeq).toBeUndefined();
  });

  it('最近推进在阈值内 → alive', () => {
    const report = assessLiveness(
      [ev({ spanId: 's1', seq: 1 }), ev({ spanId: 's2', seq: 2, timestamp: new Date(T0 + 30_000).toISOString() })],
      { now: T0 + 60_000, stallAfterMs: 120_000 },
    );
    expect(report.verdict).toBe('alive');
    expect(report.lastSeq).toBe(2);
    expect(report.idleMs).toBe(30_000);
  });

  it('超过阈值无推进 → stalled（即使 run 总时长很短也一样判）', () => {
    const report = assessLiveness([ev({ spanId: 's1', seq: 1 })], {
      now: T0 + DEFAULT_STALL_AFTER_MS + 1,
    });
    expect(report.verdict).toBe('stalled');
    expect(report.idleMs).toBe(DEFAULT_STALL_AFTER_MS + 1);
  });

  it('长跑但持续推进 → alive（墙钟口径会误杀，这里不会）', () => {
    const events = [1, 2, 3, 4, 5].map((seq) =>
      ev({ spanId: `s${seq}`, seq, timestamp: new Date(T0 + (seq - 1) * 60_000).toISOString() }),
    );
    const report = assessLiveness(events, { now: T0 + 4 * 60_000 + 10_000, stallAfterMs: 120_000 });
    expect(report.verdict).toBe('alive');
    expect(report.idleMs).toBe(10_000);
  });

  it('seq 回退 → stalled（重复投递/重放）', () => {
    const report = assessLiveness(
      [ev({ spanId: 's1', seq: 5 }), ev({ spanId: 's2', seq: 3 })],
      { now: T0 + 1_000 },
    );
    expect(report.verdict).toBe('stalled');
    expect(report.seqRegressed).toBe(true);
    expect(report.lastSeq).toBe(5);
  });

  it('时间戳不可解析 → 不退化为 stalled（不误杀）', () => {
    const report = assessLiveness([ev({ spanId: 's1', seq: 1, timestamp: 'not-a-date' })], {
      now: T0 + 10 * 60_000,
    });
    expect(report.verdict).toBe('alive');
    expect(report.idleMs).toBeUndefined();
  });

  it('isHeartbeat 只认 progress', () => {
    expect(isHeartbeat(ev({ spanId: 's1' }))).toBe(true);
    expect(isHeartbeat(ev({ spanId: 's2', type: 'step' }))).toBe(false);
  });
});