/**
 * M-XCUT-01 观测横切 — JSONL 事件事实文件 sink（事件 Claim Check，V-OBS-03）
 *
 * 计数权威源：所有 TraceEvent append 到本地 JSONL（append-only 审计事实文件），
 * TraceSummary.eventCounts 由事件流重算（不回放丢数）。
 *
 * 路径布局：`{dir}/{traceId}/{yyyy-mm}/trace-{traceId}.jsonl`
 * （base dir 可配置；月份按事件 timestamp 的 UTC 年月分区）。
 *
 * 实现：
 * - FileJsonlSink：真实 fs 落盘（mkdir -p + appendFile）。
 * - MemoryJsonlSink：内存 stub（单测用，不起 fs）。
 */
import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import type { TraceEvent } from '@dlc/contracts';

export interface JsonlSink {
  /** 追加一批事件（按 traceId + 月份分区持久化） */
  append(events: TraceEvent[]): Promise<void>;
  /** 读取某 traceId 的全部已持久化事件（跨月份分区合并） */
  readTrace(traceId: string): Promise<TraceEvent[]>;
  /**
   * G-06 度量看板 v1：读取全部已持久化事件（跨 trace / 跨月份分区；无事件 → []）。
   * 只读聚合层（metrics.ts）的持久化输入源，度量汇总用。
   */
  readAll(): Promise<TraceEvent[]>;
  /** 冲刷（保证已 append 数据落盘） */
  flush(): Promise<void>;
  /**
   * traceStoreRef：该 trace 事件存储引用路径。
   * latestEvent 用于「缓冲未落盘」时给出目标路径（sink 知道自己的路径方案）。
   */
  traceStoreRef(traceId: string, latestEvent?: TraceEvent): string | undefined;
}

export interface FileJsonlSinkOptions {
  /** 事件根目录（如 process.env.DLC_OBS_EVENTS_DIR 或 'events'） */
  dir: string;
}

/** 事件 timestamp → yyyy-mm 分区（UTC；非法时间 → 'unknown'） */
export function monthOf(timestamp: string): string {
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return 'unknown';
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** 路径段净化（防 traceId 注入路径穿越/非法字符） */
export function sanitizePathSegment(value: string): string {
  const out = value.replace(/[^A-Za-z0-9._-]/g, '_');
  return out === '' || out === '.' || out === '..' ? '_' : out;
}

/** 相对路径：`{traceId}/{yyyy-mm}/trace-{traceId}.jsonl` */
export function traceFileRelPath(traceId: string, month: string): string {
  // TODO(seams): TraceEvent 无 projectId 字段，目录按 traceId 分区（spec 允许 projectId or traceId）。
  const seg = sanitizePathSegment(traceId);
  return path.join(seg, month, `trace-${seg}.jsonl`);
}

/** 从 `trace-{sanitizedTraceId}.jsonl` 文件名还原（净化后）traceId；非法文件名 → 空串。 */
function traceIdOfFileName(fileName: string): string {
  const match = /^trace-(.+)\.jsonl$/.exec(fileName);
  return match?.[1] ?? '';
}

export class FileJsonlSink implements JsonlSink {
  private readonly dir: string;
  /** traceId → 已写文件绝对路径集合（含 readTrace 回填，重启后 ref 仍可用） */
  private readonly written = new Map<string, Set<string>>();

  constructor(options: FileJsonlSinkOptions) {
    this.dir = options.dir;
  }

  async append(events: TraceEvent[]): Promise<void> {
    // 先按 traceId 分组，再按月份分区（一批事件可能跨多个 trace）
    const byTrace = new Map<string, Map<string, TraceEvent[]>>();
    for (const event of events) {
      const month = monthOf(event.timestamp);
      let byMonth = byTrace.get(event.traceId);
      if (!byMonth) {
        byMonth = new Map();
        byTrace.set(event.traceId, byMonth);
      }
      const bucket = byMonth.get(month);
      if (bucket) bucket.push(event);
      else byMonth.set(month, [event]);
    }
    for (const [traceId, byMonth] of byTrace) {
      for (const [month, group] of byMonth) {
        const file = this.filePathFor(traceId, month);
        await mkdir(path.dirname(file), { recursive: true });
        const lines = group.map((e) => JSON.stringify(e)).join('\n');
        await appendFile(file, `${lines}\n`, 'utf8');
        this.rememberWritten(traceId, file);
      }
    }
  }

  async readTrace(traceId: string): Promise<TraceEvent[]> {
    const base = path.join(this.dir, sanitizePathSegment(traceId));
    const out: TraceEvent[] = [];
    let entries: Dirent[];
    try {
      entries = await readdir(base, { withFileTypes: true });
    } catch {
      return out; // 目录不存在 → 无事件
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const file = path.join(base, entry.name, `trace-${sanitizePathSegment(traceId)}.jsonl`);
      let content: string;
      try {
        content = await readFile(file, 'utf8');
      } catch {
        continue; // 该分区无本 trace 文件
      }
      this.rememberWritten(traceId, file);
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          out.push(JSON.parse(trimmed) as TraceEvent);
        } catch {
          // 坏行跳过（事实文件仍保留原文）
        }
      }
    }
    return out;
  }

  async flush(): Promise<void> {
    // append 均 await 完成，无内部缓冲；保留该方法满足 JsonlSink 契约
  }

  /** G-06 度量看板 v1：递归扫描事件目录，读取全部 trace-*.jsonl 事实文件。 */
  async readAll(): Promise<TraceEvent[]> {
    const out: TraceEvent[] = [];
    const walk = async (dir: string): Promise<void> => {
      let entries: Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return; // 目录不存在 → 无事件
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
          continue;
        }
        if (!entry.isFile() || !entry.name.startsWith('trace-') || !entry.name.endsWith('.jsonl')) {
          continue;
        }
        let content: string;
        try {
          content = await readFile(full, 'utf8');
        } catch {
          continue; // 文件不可读跳过（事实文件仍保留原文）
        }
        this.rememberWritten(traceIdOfFileName(entry.name), full);
        for (const line of content.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            out.push(JSON.parse(trimmed) as TraceEvent);
          } catch {
            // 坏行跳过（事实文件仍保留原文）
          }
        }
      }
    };
    await walk(this.dir);
    return out;
  }

  traceStoreRef(traceId: string, latestEvent?: TraceEvent): string | undefined {
    const written = this.written.get(traceId);
    if (written && written.size > 0) return [...written].sort().at(-1);
    if (latestEvent) return this.filePathFor(traceId, latestEvent.timestamp);
    return undefined;
  }

  private filePathFor(traceId: string, timestamp: string): string {
    return path.join(this.dir, traceFileRelPath(traceId, monthOf(timestamp)));
  }

  private rememberWritten(traceId: string, file: string): void {
    const set = this.written.get(traceId);
    if (set) set.add(file);
    else this.written.set(traceId, new Set([file]));
  }
}

export class MemoryJsonlSink implements JsonlSink {
  private readonly store = new Map<string, TraceEvent[]>();

  async append(events: TraceEvent[]): Promise<void> {
    for (const event of events) {
      const bucket = this.store.get(event.traceId);
      if (bucket) bucket.push(event);
      else this.store.set(event.traceId, [event]);
    }
  }

  async readTrace(traceId: string): Promise<TraceEvent[]> {
    return [...(this.store.get(traceId) ?? [])];
  }

  async readAll(): Promise<TraceEvent[]> {
    return [...this.store.values()].flat();
  }

  async flush(): Promise<void> {
    // 内存 sink 无落盘
  }

  traceStoreRef(traceId: string, latestEvent?: TraceEvent): string | undefined {
    const bucket = this.store.get(traceId);
    if (bucket && bucket.length > 0) return `memory://traces/${traceId}`;
    if (latestEvent) return `memory://traces/${traceId}`;
    return undefined;
  }
}
