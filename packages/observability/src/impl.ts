/**
 * M-XCUT-01 观测横切 — ObservabilityImpl（实现 @dlc/contracts-internal 的 Observability 接缝）
 *
 * 职责：
 * - emit/emitBatch：事件进内存缓冲（span 树校验旁路：违规只记 diagnostics，不丢事件）。
 * - flush：缓冲落 JSONL 事实文件（计数权威源）+ 批量 OTLP 导出（默认 Mock，不起网络）。
 * - summarize：缓冲 + 已落盘事件合并重算 TraceSummary（Claim Check：只存计数与引用）。
 *
 * 旁路原则：所有方法不抛错（树校验异常被捕获），不阻塞主流程、不改变流程语义。
 */
import type { Observability, TraceSummary } from '@dlc/contracts-internal';
import type { TraceEvent } from '@dlc/contracts';
import { SpanTreeBuilder, SpanTreeSkipped } from './span-tree.js';
import { FileJsonlSink, type JsonlSink } from './jsonl-sink.js';
import { HttpOtlpExporter, MockOtlpExporter, type OtlpExportResult, type OtlpExporter } from './otlp.js';

export interface ObservabilityImplOptions {
  /** JSONL 事实文件 sink；默认 FileJsonlSink（dir 取 eventsDir ?? DLC_OBS_EVENTS_DIR ?? 'events'） */
  sink?: JsonlSink;
  /** OTLP exporter；默认 MockOtlpExporter（不起真实 Langfuse） */
  exporter?: OtlpExporter;
  /** FileJsonlSink 的目录（默认 'events'） */
  eventsDir?: string;
  /** 设置则启用 HttpOtlpExporter（也可用 env DLC_OTLP_ENDPOINT） */
  otlpEndpoint?: string;
  otlpAuthToken?: string;
  /** 单 trace 内存缓冲上限；超限自动落盘防膨胀（默认 5000） */
  bufferLimit?: number;
}

export interface SpanTreeIssue {
  traceId: string;
  spanId: string;
  message: string;
}

export interface ObservabilityDiagnostics {
  totalEvents: number;
  validationIssues: SpanTreeIssue[];
  persistenceFailures: SpanTreeIssue[];
  exporterResults: OtlpExportResult[];
}

/** 按事件 type 分类计数（TraceSummary.eventCounts 唯一来源） */
export function countTraceEvents(events: TraceEvent[]): TraceSummary['eventCounts'] {
  const counts = { stage: 0, gate: 0, humanGate: 0, toolCall: 0 };
  for (const event of events) {
    switch (event.type) {
      case 'stage-start':
      case 'stage-end':
        counts.stage += 1;
        break;
      case 'gate':
        counts.gate += 1;
        break;
      case 'human-gate':
        counts.humanGate += 1;
        break;
      case 'tool-call':
        counts.toolCall += 1;
        break;
    }
  }
  return counts;
}

export class ObservabilityImpl implements Observability {
  private readonly sink: JsonlSink;
  private readonly exporter: OtlpExporter;
  private readonly tree: SpanTreeBuilder;
  private readonly bufferLimit: number;

  /** traceId → 内存缓冲事件（未落盘） */
  private readonly buffer = new Map<string, TraceEvent[]>();
  private readonly validationIssues: SpanTreeIssue[] = [];
  private readonly persistenceFailures: SpanTreeIssue[] = [];
  private readonly exporterResults: OtlpExportResult[] = [];
  private totalEvents = 0;

  constructor(options: ObservabilityImplOptions = {}) {
    this.sink =
      options.sink ??
      new FileJsonlSink({ dir: options.eventsDir ?? process.env.DLC_OBS_EVENTS_DIR ?? 'events' });
    if (options.exporter) {
      this.exporter = options.exporter;
    } else {
      const endpoint = options.otlpEndpoint ?? process.env.DLC_OTLP_ENDPOINT;
      this.exporter = endpoint
        ? new HttpOtlpExporter({
            endpoint,
            authToken: options.otlpAuthToken ?? process.env.DLC_OTLP_AUTH_TOKEN,
          })
        : new MockOtlpExporter();
    }
    this.tree = new SpanTreeBuilder();
    this.bufferLimit = options.bufferLimit ?? 5000;
  }

  async emit(event: TraceEvent): Promise<void> {
    this.ingest([event]);
  }

  async emitBatch(events: TraceEvent[]): Promise<void> {
    this.ingest(events);
  }

  async summarize(traceId: string): Promise<TraceSummary> {
    const buffered = this.buffer.get(traceId) ?? [];
    const persisted = await this.sink.readTrace(traceId);
    const events = [...buffered, ...persisted];
    return {
      eventCounts: countTraceEvents(events),
      traceStoreRef: this.sink.traceStoreRef(traceId, buffered.at(-1)),
    };
  }

  async flush(): Promise<void> {
    const flushed: TraceEvent[] = [];
    for (const [traceId, arr] of [...this.buffer]) {
      if (arr.length === 0) continue;
      const events = arr.splice(0, arr.length);
      try {
        await this.sink.append(events);
        flushed.push(...events);
      } catch (err) {
        this.persistenceFailures.push({
          traceId,
          spanId: events[0]?.spanId ?? '',
          message: err instanceof Error ? err.message : String(err),
        });
        this.restoreBuffer(traceId, events);
      }
    }
    if (flushed.length > 0) {
      const result = await this.exporter.exportTraces(flushed);
      this.exporterResults.push(result);
    }
  }

  /** 旁路诊断信息（非接缝成员，供测试/运维观察） */
  getDiagnostics(): ObservabilityDiagnostics {
    return {
      totalEvents: this.totalEvents,
      validationIssues: [...this.validationIssues],
      persistenceFailures: [...this.persistenceFailures],
      exporterResults: [...this.exporterResults],
    };
  }

  /**
   * G-06 度量看板 v1：只读事件源（内存缓冲 + 已落盘合并，不改变任何状态）。
   * 度量聚合层（metrics.ts）的输入；缓冲与落盘不重叠（flush/persist 均先 splice 再 append，
   * 失败回补缓冲），此处仍按 spanId 去重兜底。sink 无全量枚举（readAll 抛错）时仅返回缓冲。
   */
  async readEvents(): Promise<TraceEvent[]> {
    const buffered = [...this.buffer.values()].flat();
    const seen = new Set(buffered.map((event) => event.spanId));
    let persisted: TraceEvent[] = [];
    try {
      persisted = await this.sink.readAll();
    } catch {
      persisted = [];
    }
    return [...buffered, ...persisted.filter((event) => !seen.has(event.spanId))];
  }

  private ingest(events: TraceEvent[]): void {
    for (const event of events) {
      try {
        this.tree.add(event);
      } catch (err) {
        // progress 等心跳事件不进树，属正常路径（事件仍进缓冲/JSONL），不入 diagnostics
        if (!(err instanceof SpanTreeSkipped)) {
          this.validationIssues.push({
            traceId: event.traceId,
            spanId: event.spanId,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
      const bucket = this.buffer.get(event.traceId);
      if (bucket) bucket.push(event);
      else this.buffer.set(event.traceId, [event]);
      this.totalEvents += 1;
    }
    // 单 trace 缓冲超限 → 自动落盘（不触发 OTLP 导出，防内存膨胀）
    for (const [traceId] of [...this.buffer]) {
      const bucket = this.buffer.get(traceId);
      if (bucket && bucket.length >= this.bufferLimit) void this.persist(traceId);
    }
  }

  private async persist(traceId: string): Promise<void> {
    const bucket = this.buffer.get(traceId);
    if (!bucket || bucket.length === 0) return;
    const events = bucket.splice(0, bucket.length);
    try {
      await this.sink.append(events);
    } catch (err) {
      this.persistenceFailures.push({
        traceId,
        spanId: events[0]?.spanId ?? '',
        message: err instanceof Error ? err.message : String(err),
      });
      this.restoreBuffer(traceId, events);
    }
  }

  private restoreBuffer(traceId: string, events: TraceEvent[]): void {
    const bucket = this.buffer.get(traceId) ?? [];
    bucket.unshift(...events);
    this.buffer.set(traceId, bucket);
  }
}

/** 便捷工厂：默认配置（FileJsonlSink + MockOtlpExporter） */
export function createObservability(options: ObservabilityImplOptions = {}): ObservabilityImpl {
  return new ObservabilityImpl(options);
}
