/**
 * M-XCUT-01 观测横切 — OTLP exporter（Langfuse 兼容）
 *
 * Langfuse OTLP ingest 端点：/api/public/otel/v1/traces，带
 * `x-langfuse-ingestion-version: 4` 头（接缝设计 v0.3 契约#5，PoC 已实证）。
 *
 * 假成功 bug 防护：Langfuse 对 OTLP 批量导入始终返回 **207 Multi-Status**，
 * 成功/失败体现在响应体 `errors` 数组里 —— 必须解析 errors，不能只看 2xx。
 *
 * MVP 分层：
 * - OtlpExporter       —— 抽象接口（依赖倒置，便于集成阶段接真 Langfuse）。
 * - MockOtlpExporter   —— 本地 stub（默认路径，仅记录，不起网络）。
 * - HttpOtlpExporter   —— 真实 HTTP 实现（Node 内置 fetch），仅当显式配置
 *                         endpoint（构造参数或 DLC_OTLP_ENDPOINT env）才启用。
 *
 * id 转换：OTLP 要求 traceId=16 字节 hex(32)、spanId=8 字节 hex(16)。
 * UUID 去横线直用；其他短 id 用 sha256 截断（确定性，MVP 够用）。
 */
import { createHash } from 'node:crypto';
import type { TraceEvent } from '@dlc/contracts';

export const LANGFUSE_OTLP_PATH = '/api/public/otel/v1/traces';
export const LANGFUSE_INGESTION_VERSION = '4';

export interface OtlpError {
  code?: string | number;
  message?: string;
  traceId?: string;
  spanId?: string;
}

export interface OtlpExportResult {
  /** false = 导出失败/部分失败（含 207 且 errors 非空） */
  ok: boolean;
  /** HTTP 状态码；网络层失败为 0 */
  status: number;
  /** 解析出的错误清单（Langfuse 207 errors / 非 2xx / 网络错误） */
  errors: OtlpError[];
}

export interface OtlpExporter {
  exportTraces(events: TraceEvent[]): Promise<OtlpExportResult>;
}

// ---------------------------------------------------------------------------
// id 转换
// ---------------------------------------------------------------------------

function toHex(id: string): string {
  const stripped = id.replace(/[^0-9a-fA-F]/g, '');
  if (stripped.length >= 32) return stripped.toLowerCase();
  return createHash('sha256').update(id).digest('hex');
}

/** traceId → 32 hex（16 字节） */
export function toHexTraceId(id: string): string {
  return toHex(id).slice(0, 32).padEnd(32, '0');
}

/** spanId → 16 hex（8 字节） */
export function toHexSpanId(id: string): string {
  return toHex(id).slice(0, 16).padEnd(16, '0');
}

// ---------------------------------------------------------------------------
// OTLP/JSON payload（protobuf JSON 映射的最小子集）
// ---------------------------------------------------------------------------

export interface OtlpAttribute {
  key: string;
  value: {
    stringValue?: string;
    intValue?: string;
    boolValue?: boolean;
  };
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  /** SPAN_KIND_INTERNAL = 1 */
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes?: OtlpAttribute[];
}

export interface OtlpTracePayload {
  resourceSpans: Array<{
    resource?: { attributes: OtlpAttribute[] };
    scopeSpans: Array<{ scope: { name: string }; spans: OtlpSpan[] }>;
  }>;
}

export function toOtlpTracePayload(events: TraceEvent[]): OtlpTracePayload {
  const spans: OtlpSpan[] = events.map((event) => {
    const startMs = Date.parse(event.timestamp);
    const startNs = (Number.isNaN(startMs) ? Date.now() : startMs) * 1_000_000;
    const durationNs = (event.metrics?.durationMs ?? 0) * 1_000_000;

    const attributes: OtlpAttribute[] = [
      { key: 'dlc.event.type', value: { stringValue: event.type } },
    ];
    if (event.stageId) attributes.push({ key: 'dlc.stage.id', value: { stringValue: event.stageId } });
    if (event.status) attributes.push({ key: 'dlc.event.status', value: { stringValue: event.status } });
    if (event.channel) attributes.push({ key: 'dlc.event.channel', value: { stringValue: event.channel } });
    if (event.metrics?.tokens !== undefined) {
      attributes.push({ key: 'dlc.metrics.tokens', value: { intValue: String(event.metrics.tokens) } });
    }
    if (event.metrics?.durationMs !== undefined) {
      attributes.push({ key: 'dlc.metrics.duration_ms', value: { intValue: String(event.metrics.durationMs) } });
    }

    const span: OtlpSpan = {
      traceId: toHexTraceId(event.traceId),
      spanId: toHexSpanId(event.spanId),
      name: event.stageId ? `${event.type}:${event.stageId}` : event.type,
      kind: 1,
      startTimeUnixNano: String(startNs),
      endTimeUnixNano: String(startNs + durationNs),
      attributes,
    };
    if (event.parentSpanId) span.parentSpanId = toHexSpanId(event.parentSpanId);
    return span;
  });

  return {
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'dlc-observability' } }] },
        scopeSpans: [{ scope: { name: 'dlc' }, spans }],
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Mock exporter（默认路径：本地 stub，仅记录）
// ---------------------------------------------------------------------------

export class MockOtlpExporter implements OtlpExporter {
  /** 每次 exportTraces 收到的事件批次 */
  readonly calls: TraceEvent[][] = [];
  lastResult: OtlpExportResult = { ok: true, status: 200, errors: [] };

  constructor(result?: OtlpExportResult) {
    if (result) this.lastResult = result;
  }

  async exportTraces(events: TraceEvent[]): Promise<OtlpExportResult> {
    this.calls.push(events);
    this.lastResult = this.lastResult ?? { ok: true, status: 200, errors: [] };
    return this.lastResult;
  }
}

// ---------------------------------------------------------------------------
// Http exporter（真实 HTTP，Node 内置 fetch；默认不启用）
// ---------------------------------------------------------------------------

export interface HttpOtlpExporterOptions {
  /** 完整 OTLP traces 端点（如 http://host:3000/api/public/otel/v1/traces） */
  endpoint: string;
  /** Langfuse 公钥:私钥（Authorization: Bearer），可选 */
  authToken?: string;
  /** 单次导出超时 ms，默认 10_000 */
  timeoutMs?: number;
  /** 可注入 fetch（单测 stub；默认全局 fetch） */
  fetchImpl?: typeof fetch;
}

export class HttpOtlpExporter implements OtlpExporter {
  private readonly endpoint: string;
  private readonly authToken?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpOtlpExporterOptions) {
    this.endpoint = options.endpoint;
    this.authToken = options.authToken;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async exportTraces(events: TraceEvent[]): Promise<OtlpExportResult> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-langfuse-ingestion-version': LANGFUSE_INGESTION_VERSION,
    };
    if (this.authToken) headers.authorization = `Bearer ${this.authToken}`;

    let res: Response;
    try {
      res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(toOtlpTracePayload(events)),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      return {
        ok: false,
        status: 0,
        errors: [{ message: err instanceof Error ? err.message : String(err) }],
      };
    }

    const status = res.status;
    if (status === 207) {
      // Langfuse 始终 207：成功与否看 errors 数组（假成功 bug 防护）
      let errors: OtlpError[] = [];
      try {
        const data = (await res.json()) as Partial<{ errors: unknown }>;
        if (Array.isArray(data?.errors)) errors = data.errors.map(normalizeOtlpError);
      } catch {
        errors = [{ code: 207, message: '207 response body is not valid JSON' }];
      }
      return { ok: errors.length === 0, status, errors };
    }

    if (res.ok) return { ok: true, status, errors: [] };
    return { ok: false, status, errors: [{ code: status, message: `OTLP export failed with HTTP ${status}` }] };
  }
}

function normalizeOtlpError(raw: unknown): OtlpError {
  if (typeof raw !== 'object' || raw === null) return { message: String(raw) };
  const record = raw as Record<string, unknown>;
  return {
    code: typeof record.code === 'string' || typeof record.code === 'number' ? record.code : undefined,
    message: typeof record.message === 'string' ? record.message : undefined,
    traceId: typeof record.traceId === 'string' ? record.traceId : undefined,
    spanId: typeof record.spanId === 'string' ? record.spanId : undefined,
  };
}
