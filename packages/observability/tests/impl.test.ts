/**
 * ObservabilityImpl：emit/emitBatch + summarize 计数 + flush 落盘 + 旁路（树违规不丢事件）
 */
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TraceEvent } from '@dlc/contracts';
import {
  FileJsonlSink,
  MemoryJsonlSink,
  MockOtlpExporter,
  ObservabilityImpl,
  SAMPLE_RATE,
  countTraceEvents,
} from '../src/index.js';

const TS = '2025-03-14T10:00:00.000Z';
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function ev(over: Partial<TraceEvent> & { spanId: string }): TraceEvent {
  return { traceId: 'tr-1', type: 'stage-start', timestamp: TS, ...over };
}

/** 一次完整 span 树事件流（1 stage-start + 1 gate + 1 human-gate + 1 tool-call + 1 stage-end） */
function fullTrace(): TraceEvent[] {
  return [
    ev({ spanId: 'stage-1', type: 'stage-start', stageId: 'requirement' }),
    ev({ spanId: 'gate-1', type: 'gate', parentSpanId: 'stage-1', stageId: 'requirement' }),
    ev({ spanId: 'hg-1', type: 'human-gate', parentSpanId: 'stage-1', stageId: 'requirement' }),
    ev({ spanId: 'tc-1', type: 'tool-call', parentSpanId: 'hg-1', stageId: 'requirement' }),
    ev({ spanId: 'stage-1-end', type: 'stage-end', parentSpanId: 'stage-1', stageId: 'requirement' }),
  ];
}

describe('ObservabilityImpl.emit / emitBatch / summarize', () => {
  it('emit 单条 + summarize：按类型分类计数', async () => {
    const impl = new ObservabilityImpl({ sink: new MemoryJsonlSink(), exporter: new MockOtlpExporter() });
    for (const e of fullTrace()) await impl.emit(e);

    const summary = await impl.summarize('tr-1');
    expect(summary.eventCounts).toEqual({ stage: 2, gate: 1, humanGate: 1, toolCall: 1 });
  });

  it('emitBatch 批量 + summarize 计数', async () => {
    const impl = new ObservabilityImpl({ sink: new MemoryJsonlSink(), exporter: new MockOtlpExporter() });
    await impl.emitBatch(fullTrace());

    const summary = await impl.summarize('tr-1');
    expect(summary.eventCounts).toEqual({ stage: 2, gate: 1, humanGate: 1, toolCall: 1 });
  });

  it('多 trace 独立计数；未上报 trace 返回全 0', async () => {
    const impl = new ObservabilityImpl({ sink: new MemoryJsonlSink(), exporter: new MockOtlpExporter() });
    await impl.emit(ev({ spanId: 'a', traceId: 'tr-1', type: 'gate' }));
    await impl.emit(ev({ spanId: 'b', traceId: 'tr-2', type: 'tool-call' }));

    expect((await impl.summarize('tr-1')).eventCounts.gate).toBe(1);
    expect((await impl.summarize('tr-2')).eventCounts.toolCall).toBe(1);
    expect((await impl.summarize('tr-x')).eventCounts).toEqual({ stage: 0, gate: 0, humanGate: 0, toolCall: 0 });
  });

  it('countTraceEvents 纯函数计数', () => {
    expect(countTraceEvents(fullTrace())).toEqual({ stage: 2, gate: 1, humanGate: 1, toolCall: 1 });
  });
});

describe('ObservabilityImpl.flush → JSONL 落盘', () => {
  it('flush 把缓冲写进 JSONL 文件，summarize 不重复计数（缓冲 + 磁盘合并）', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'obs-impl-'));
    tmpDirs.push(dir);
    const impl = new ObservabilityImpl({ sink: new FileJsonlSink({ dir }), exporter: new MockOtlpExporter() });

    await impl.emitBatch(fullTrace());
    // flush 前：事件只在内存缓冲，磁盘还没有
    expect(existsSync(path.join(dir, '_noproject', 'tr-1', '2025-03', 'trace-tr-1.jsonl'))).toBe(false);
    expect((await impl.summarize('tr-1')).eventCounts.stage).toBe(2);

    await impl.flush();
    const file = path.join(dir, '_noproject', 'tr-1', '2025-03', 'trace-tr-1.jsonl');
    expect(existsSync(file)).toBe(true);
    const summary = await impl.summarize('tr-1');
    expect(summary.eventCounts).toEqual({ stage: 2, gate: 1, humanGate: 1, toolCall: 1 }); // 不重复
    expect(summary.traceStoreRef).toBe(file);
  });

  it('flush 后 emit 新事件 → summarize 合并新旧（不丢、不重）', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'obs-impl-'));
    tmpDirs.push(dir);
    const impl = new ObservabilityImpl({ sink: new FileJsonlSink({ dir }), exporter: new MockOtlpExporter() });

    await impl.emit(ev({ spanId: 's1', type: 'stage-start', stageId: 'requirement' }));
    await impl.flush();
    await impl.emit(ev({ spanId: 'g1', type: 'gate', parentSpanId: 's1', stageId: 'requirement' }));

    const summary = await impl.summarize('tr-1');
    expect(summary.eventCounts).toEqual({ stage: 1, gate: 1, humanGate: 0, toolCall: 0 });
  });

  it('flush 调用 exporter 一次，传入全部待导出事件', async () => {
    const exporter = new MockOtlpExporter();
    const impl = new ObservabilityImpl({ sink: new MemoryJsonlSink(), exporter });
    await impl.emitBatch(fullTrace());
    await impl.flush();

    expect(exporter.calls).toHaveLength(1);
    expect(exporter.calls[0]).toHaveLength(5);
  });

  it('无缓冲事件时 flush 不触发 exporter', async () => {
    const exporter = new MockOtlpExporter();
    const impl = new ObservabilityImpl({ sink: new MemoryJsonlSink(), exporter });
    await impl.flush();
    expect(exporter.calls).toHaveLength(0);
  });
});

describe('ObservabilityImpl 旁路语义', () => {
  it('坏 parent / 重复 spanId 事件：emit 不抛错，事件仍计数，问题记入 diagnostics', async () => {
    const impl = new ObservabilityImpl({ sink: new MemoryJsonlSink(), exporter: new MockOtlpExporter() });
    await impl.emit(ev({ spanId: 'orphan', type: 'tool-call', parentSpanId: 'ghost' }));
    await impl.emit(ev({ spanId: 'dup', type: 'stage-start', stageId: 'requirement' }));
    await impl.emit(ev({ spanId: 'dup', type: 'stage-end', stageId: 'requirement' }));

    // 事实文件计数权威源：结构违规事件仍计入（不丢事件）
    const summary = await impl.summarize('tr-1');
    expect(summary.eventCounts).toEqual({ stage: 2, gate: 0, humanGate: 0, toolCall: 1 });

    const diag = impl.getDiagnostics();
    expect(diag.validationIssues).toHaveLength(2);
    expect(diag.validationIssues.map((i) => i.spanId)).toEqual(['orphan', 'dup']);
    expect(diag.totalEvents).toBe(3);
  });

  it('bufferLimit：超限自动落盘防内存膨胀，summarize 计数仍完整', async () => {
    const sink = new MemoryJsonlSink();
    const impl = new ObservabilityImpl({ sink, exporter: new MockOtlpExporter(), bufferLimit: 2 });

    await impl.emit(ev({ spanId: 'a', type: 'stage-start', stageId: 'requirement' }));
    await impl.emit(ev({ spanId: 'b', type: 'gate', parentSpanId: 'a' }));
    await impl.emit(ev({ spanId: 'c', type: 'tool-call', parentSpanId: 'a' }));

    const summary = await impl.summarize('tr-1');
    expect(summary.eventCounts).toEqual({ stage: 1, gate: 1, humanGate: 0, toolCall: 1 });

    // 前两个事件已落盘（sink），第三个仍在 impl 缓冲
    expect((await sink.readTrace('tr-1')).map((e) => e.spanId)).toEqual(['a', 'b']);
    expect(impl.getDiagnostics().totalEvents).toBe(3);
  });
});

describe('ADR-012 D4/D6/D7 导出与分区', () => {
  const T = '2026-12-12T10:00:00.000Z';
  function ev(over: Partial<TraceEvent> & { spanId: string }): TraceEvent {
    return { traceId: 'tr-x', type: 'stage-start', timestamp: T, ...over };
  }

  it('JSONL 先落盘再导出；导出拿到全量事件（不采样，D6）', async () => {
    const seen: TraceEvent[][] = [];
    const impl = new ObservabilityImpl({
      sink: new MemoryJsonlSink(),
      exporter: { exportTraces: async (e) => (seen.push(e), { ok: true, status: 200, errors: [] }) },
    });
    const events = Array.from({ length: 50 }, (_, i) => ev({ spanId: `s${i}`, seq: i + 1 }));
    await impl.emitBatch(events);
    await impl.flush();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toHaveLength(50); // 50 条全导出，无抽样
    expect(SAMPLE_RATE).toBe(1);
  });

  it('导出失败进重传队列，下次 flush 一并重试；成功后队列清空（D7）', async () => {
    const calls: number[] = [];
    let fail = true;
    const impl = new ObservabilityImpl({
      sink: new MemoryJsonlSink(),
      exporter: {
        exportTraces: async (e) => {
          calls.push(e.length);
          return fail
            ? { ok: false, status: 207, errors: [{ message: 'partial' }] }
            : { ok: true, status: 200, errors: [] };
        },
      },
    });
    await impl.emitBatch([ev({ spanId: 'a', seq: 1 }), ev({ spanId: 'b', seq: 2 })]);
    await impl.flush();
    expect(impl.getDiagnostics().retryQueueDepth).toBe(2);
    expect(impl.getDiagnostics().consecutiveExportFailures).toBe(1);

    fail = false;
    await impl.emitBatch([ev({ spanId: 'c', seq: 3 })]);
    await impl.flush();
    expect(calls.at(-1)).toBe(3); // 2 条积压 + 1 条新增
    expect(impl.getDiagnostics().retryQueueDepth).toBe(0);
    expect(impl.getDiagnostics().consecutiveExportFailures).toBe(0);
  });

  it('重传队列超过上限时最旧的降级为「已落盘未上报」，主流程不阻塞（D7）', async () => {
    const impl = new ObservabilityImpl({
      sink: new MemoryJsonlSink(),
      exporter: { exportTraces: async () => ({ ok: false, status: 500, errors: [] }) },
      maxRetryQueue: 2,
    });
    await impl.emitBatch([ev({ spanId: 'a', seq: 1 }), ev({ spanId: 'b', seq: 2 }), ev({ spanId: 'c', seq: 3 })]);
    await impl.flush();
    const d = impl.getDiagnostics();
    expect(d.retryQueueDepth).toBe(2);
    expect(d.unreportedEvents).toBe(1);
    // 事实文件不受影响：仍能读回全部 3 条
    expect(await impl.readEvents()).toHaveLength(3);
  });
});
