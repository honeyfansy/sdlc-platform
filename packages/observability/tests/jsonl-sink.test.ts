/**
 * JSONL 事实文件 sink：路径布局、append/flush/readTrace 往返、月份分区、净化、ref
 */
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TraceEvent } from '@dlc/contracts';
import {
  FileJsonlSink,
  MemoryJsonlSink,
  monthOf,
  sanitizePathSegment,
  traceFileRelPath,
} from '../src/index.js';

const tmpDirs: string[] = [];

async function makeTmpDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'obs-jsonl-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function ev(spanId: string, timestamp: string, traceId = 'tr-1'): TraceEvent {
  return { traceId, spanId, type: 'tool-call', timestamp };
}

describe('FileJsonlSink', () => {
  it('append + flush 落盘到 {dir}/{traceId}/{yyyy-mm}/trace-{traceId}.jsonl，内容可往返', async () => {
    const dir = await makeTmpDir();
    const sink = new FileJsonlSink({ dir });
    const events = [ev('a', '2025-03-14T10:00:00.000Z'), ev('b', '2025-03-15T09:00:00.000Z')];

    await sink.append(events);
    await sink.flush();

    const rel = traceFileRelPath('tr-1', '2025-03');
    const file = path.join(dir, rel);
    const raw = await readFile(file, 'utf8');
    const lines = raw.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => (JSON.parse(l) as TraceEvent).spanId)).toEqual(['a', 'b']);

    const readBack = await sink.readTrace('tr-1');
    expect(readBack).toHaveLength(2);
    expect(readBack.map((e) => e.spanId)).toEqual(['a', 'b']);
  });

  it('按事件月份分区：跨月事件写到不同文件，readTrace 合并', async () => {
    const dir = await makeTmpDir();
    const sink = new FileJsonlSink({ dir });
    await sink.append([
      ev('m1', '2025-03-14T10:00:00.000Z'),
      ev('m2', '2025-04-01T00:00:00.000Z'),
    ]);
    await sink.flush();

    expect(existsSync(path.join(dir, '_noproject', 'tr-1', '2025-03', 'trace-tr-1.jsonl'))).toBe(true);
    expect(existsSync(path.join(dir, '_noproject', 'tr-1', '2025-04', 'trace-tr-1.jsonl'))).toBe(true);

    const readBack = await sink.readTrace('tr-1');
    expect(readBack.map((e) => e.spanId).sort()).toEqual(['m1', 'm2']);
  });

  it('一批事件跨多个 trace → 各写各的文件', async () => {
    const dir = await makeTmpDir();
    const sink = new FileJsonlSink({ dir });
    await sink.append([ev('a', '2025-03-14T10:00:00.000Z', 'tr-1'), ev('b', '2025-03-14T10:00:00.000Z', 'tr-2')]);
    await sink.flush();

    expect(existsSync(path.join(dir, '_noproject', 'tr-1', '2025-03', 'trace-tr-1.jsonl'))).toBe(true);
    expect(existsSync(path.join(dir, '_noproject', 'tr-2', '2025-03', 'trace-tr-2.jsonl'))).toBe(true);
    expect(await sink.readTrace('tr-1')).toHaveLength(1);
    expect(await sink.readTrace('tr-2')).toHaveLength(1);
  });

  it('traceStoreRef：落盘后指向最近月份文件；缓冲未落盘时按 latestEvent 给目标路径', async () => {
    const dir = await makeTmpDir();
    const sink = new FileJsonlSink({ dir });
    expect(sink.traceStoreRef('tr-1')).toBeUndefined();

    const ref = sink.traceStoreRef('tr-1', ev('b', '2025-03-14T10:00:00.000Z'));
    expect(ref).toBe(path.join(dir, '_noproject', 'tr-1', '2025-03', 'trace-tr-1.jsonl'));

    await sink.append([ev('a', '2025-04-02T00:00:00.000Z')]);
    await sink.flush();
    expect(sink.traceStoreRef('tr-1')).toBe(path.join(dir, '_noproject', 'tr-1', '2025-04', 'trace-tr-1.jsonl'));
  });

  it('readTrace 回填 written → 重启后 traceStoreRef 仍可用', async () => {
    const dir = await makeTmpDir();
    const sink = new FileJsonlSink({ dir });
    await sink.append([ev('a', '2025-03-14T10:00:00.000Z')]);
    await sink.flush();

    const fresh = new FileJsonlSink({ dir }); // 模拟进程重启（written 为空）
    await fresh.readTrace('tr-1');
    expect(fresh.traceStoreRef('tr-1')).toBe(path.join(dir, '_noproject', 'tr-1', '2025-03', 'trace-tr-1.jsonl'));
  });

  it('无目录/无文件 → readTrace 返回空数组', async () => {
    const dir = await makeTmpDir();
    const sink = new FileJsonlSink({ dir });
    expect(await sink.readTrace('nope')).toEqual([]);
  });

  it('sanitizePathSegment 防路径穿越/非法字符', () => {
    expect(sanitizePathSegment('../evil')).toBe('.._evil');
    expect(sanitizePathSegment('a b/c')).toBe('a_b_c');
    expect(sanitizePathSegment('..')).toBe('_');
    expect(sanitizePathSegment('tr-1')).toBe('tr-1');
  });

  it('monthOf 用 UTC 年月；非法时间 → unknown', () => {
    expect(monthOf('2025-03-14T10:00:00.000Z')).toBe('2025-03');
    expect(monthOf('2025-12-31T23:59:59.999Z')).toBe('2025-12');
    expect(monthOf('not-a-date')).toBe('unknown');
  });
});

describe('MemoryJsonlSink', () => {
  it('append/readTrace/flush/ref 内存往返', async () => {
    const sink = new MemoryJsonlSink();
    await sink.append([ev('a', '2025-03-14T10:00:00.000Z')]);
    await sink.flush();
    const readBack = await sink.readTrace('tr-1');
    expect(readBack).toHaveLength(1);
    expect(readBack[0]!.spanId).toBe('a');
    expect(sink.traceStoreRef('tr-1')).toBe('memory://traces/tr-1');
    expect(sink.traceStoreRef('ghost')).toBeUndefined();
  });
});

describe('FileJsonlSink 分区键 projectId + traceId（ADR-012 D4）', () => {
  it('同 traceId 不同 projectId 落不同项目段，readTrace 合并', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'obs-sink-'));
    tmpDirs.push(dir);
    const sink = new FileJsonlSink({ dir });
    const base = { traceId: 'tr-9', type: 'stage-start' as const, stageId: 'develop', timestamp: '2025-03-01T00:00:00.000Z' };

    await sink.append([
      { ...base, spanId: 'p1-s1', projectId: 'proj-a' },
      { ...base, spanId: 'p2-s1', projectId: 'proj-b' },
      { ...base, spanId: 'n-s1' }, // 无 projectId → _noproject
    ]);

    expect(existsSync(path.join(dir, 'proj-a', 'tr-9', '2025-03', 'trace-tr-9.jsonl'))).toBe(true);
    expect(existsSync(path.join(dir, 'proj-b', 'tr-9', '2025-03', 'trace-tr-9.jsonl'))).toBe(true);
    expect(existsSync(path.join(dir, '_noproject', 'tr-9', '2025-03', 'trace-tr-9.jsonl'))).toBe(true);

    const merged = await sink.readTrace('tr-9');
    expect(merged.map((e) => e.spanId).sort()).toEqual(['n-s1', 'p1-s1', 'p2-s1']);
  });
});
