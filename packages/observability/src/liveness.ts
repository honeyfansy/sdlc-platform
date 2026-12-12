/**
 * M-XCUT-01 观测横切 — run 存活检测（ADR-012 D5）
 *
 * 约定：**进展心跳就是 `progress` 事件**，不另建第二套心跳协议。
 *
 * 判死口径：看 `seq` 是否还在推进（no-progress 时钟），
 * 不看「run 跑了多久」——墙钟会让长跑但正常推进的 run 被误杀，
 * 也无法区分「卡在 LLM 调用」与「进程已死」。
 *
 * 本模块是纯函数：输入事件流 + 当前时刻，输出裁决；不读时钟、不落盘。
 */
import type { TraceEvent } from '@dlc/contracts';

/** 默认失联阈值：2 分钟内没有任何带 seq 的事件推进 → 判定 stalled */
export const DEFAULT_STALL_AFTER_MS = 120_000;

export type LivenessVerdict = 'alive' | 'stalled' | 'unknown';

export interface LivenessOptions {
  /** 当前时刻（ms epoch）；由调用方注入，便于测试 */
  now: number;
  /** 失联阈值（ms），默认 {@link DEFAULT_STALL_AFTER_MS} */
  stallAfterMs?: number;
}

export interface LivenessReport {
  verdict: LivenessVerdict;
  /** 已观测到的最大 seq（无任何带 seq 事件 → undefined） */
  lastSeq?: number;
  /** 最近一次带 seq 事件的时间戳（原样回填，可能是非法时间字符串） */
  lastProgressAt?: string;
  /** 距最近一次推进的毫秒数；时间戳不可解析时 undefined */
  idleMs?: number;
  /**
   * 是否观测到 seq 回退（重复投递 / 乱序 / 事件被重放）。
   * 回退本身即判 stalled：同一 run 内 seq 必须单调递增。
   */
  seqRegressed: boolean;
}

/** 是否为进展心跳事件（D5：progress 即心跳） */
export function isHeartbeat(event: TraceEvent): boolean {
  return event.type === 'progress';
}

/**
 * 由事件流裁决 run 是否还活着。
 *
 * - 无任何带 `seq` 的事件 → `unknown`（尚未开始或事件流不完整，不下死判）。
 * - seq 出现回退 → `stalled`（不论时间）。
 * - 距最近推进超过 `stallAfterMs` → `stalled`；否则 `alive`。
 */
export function assessLiveness(events: TraceEvent[], options: LivenessOptions): LivenessReport {
  const stallAfterMs = options.stallAfterMs ?? DEFAULT_STALL_AFTER_MS;
  let lastSeq: number | undefined;
  let lastAtMs: number | undefined;
  let lastProgressAt: string | undefined;
  let seqRegressed = false;

  for (const event of events) {
    if (typeof event.seq !== 'number') continue;
    if (lastSeq !== undefined && event.seq < lastSeq) seqRegressed = true;
    if (lastSeq === undefined || event.seq >= lastSeq) lastSeq = event.seq;
    const at = Date.parse(event.timestamp);
    if (Number.isNaN(at)) continue;
    if (lastAtMs === undefined || at >= lastAtMs) {
      lastAtMs = at;
      lastProgressAt = event.timestamp;
    }
  }

  if (lastSeq === undefined) {
    return { verdict: 'unknown', seqRegressed };
  }
  if (seqRegressed) {
    const idleMs = lastAtMs === undefined ? undefined : Math.max(0, options.now - lastAtMs);
    return { verdict: 'stalled', lastSeq, lastProgressAt, idleMs, seqRegressed };
  }
  if (lastAtMs === undefined) {
    // 有 seq 但时间戳全不可解析：无法计时，按「未失联」处理（不误杀）
    return { verdict: 'alive', lastSeq, seqRegressed };
  }

  const idleMs = Math.max(0, options.now - lastAtMs);
  return {
    verdict: idleMs > stallAfterMs ? 'stalled' : 'alive',
    lastSeq,
    lastProgressAt,
    idleMs,
    seqRegressed,
  };
}