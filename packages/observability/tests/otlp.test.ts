/**
 * OTLP exporter：207 errors 解析（假成功 bug 防护）、payload 转换、Mock/Http 行为
 */
import { describe, expect, it } from 'vitest';
import type { TraceEvent } from '@dlc/contracts';
import {
  HttpOtlpExporter,
  LANGFUSE_INGESTION_VERSION,
  MockOtlpExporter,
  toHexSpanId,
  toHexTraceId,
  toOtlpTracePayload,
} from '../src/index.js';

const TS = '2025-03-14T10:00:00.000Z';

function ev(over: Partial<TraceEvent> & { spanId: string }): TraceEvent {
  return { traceId: 'tr-1', type: 'stage-start', timestamp: TS, ...over };
}

function events(): TraceEvent[] {
  return [
    ev({ spanId: 'stage-1', type: 'stage-start', stageId: 'requirement', channel: 'orchestration' }),
    ev({
      spanId: 'tc-1',
      type: 'tool-call',
      parentSpanId: 'stage-1',
      stageId: 'requirement',
      status: 'error',
      metrics: { tokens: 1500, durationMs: 250 },
      channel: 'sidecar',
    }),
  ];
}

/** 极简 Response stub（仅暴露 exportTraces 用到的成员） */
function fakeResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

describe('OTLP payload 转换', () => {
  it('traceId=32 hex、spanId=16 hex、parentSpanId 映射', () => {
    const payload = toOtlpTracePayload(events());
    const spans = payload.resourceSpans[0]!.scopeSpans[0]!.spans;
    expect(spans).toHaveLength(2);

    const stage = spans[0]!;
    expect(stage.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(stage.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(stage.name).toBe('stage-start:requirement');
    expect(stage.parentSpanId).toBeUndefined();

    const tc = spans[1]!;
    expect(tc.parentSpanId).toBe(stage.spanId);
    expect(tc.attributes).toEqual(
      expect.arrayContaining([
        { key: 'dlc.event.type', value: { stringValue: 'tool-call' } },
        { key: 'dlc.event.status', value: { stringValue: 'error' } },
        { key: 'dlc.metrics.tokens', value: { intValue: '1500' } },
      ]),
    );
    expect(payload.resourceSpans[0]!.resource!.attributes[0]).toEqual({
      key: 'service.name',
      value: { stringValue: 'dlc-observability' },
    });
  });

  it('id 转换：UUID 直用、短 id 走 sha256 截断、确定性', () => {
    expect(toHexTraceId('3f2504e0-4f89-41d3-9a0c-0305e82c3301')).toHaveLength(32);
    expect(toHexTraceId('3f2504e0-4f89-41d3-9a0c-0305e82c3301')).toMatch(/^[0-9a-f]{32}$/);
    expect(toHexSpanId('3f2504e0-4f89-41d3-9a0c-0305e82c3301')).toHaveLength(16);
    // 短 id 确定性
    expect(toHexSpanId('stage-1')).toBe(toHexSpanId('stage-1'));
    expect(toHexSpanId('stage-1')).not.toBe(toHexSpanId('stage-2'));
  });
});

describe('MockOtlpExporter', () => {
  it('记录调用批次并返回配置结果', async () => {
    const exporter = new MockOtlpExporter({ ok: false, status: 207, errors: [{ message: 'boom' }] });
    const result = await exporter.exportTraces(events());
    expect(result.ok).toBe(false);
    expect(result.errors[0]!.message).toBe('boom');
    expect(exporter.calls).toHaveLength(1);
    expect(exporter.calls[0]).toHaveLength(2);

    const exporter2 = new MockOtlpExporter();
    expect(await exporter2.exportTraces([])).toEqual({ ok: true, status: 200, errors: [] });
  });
});

describe('HttpOtlpExporter（stub fetch，不起真实 Langfuse）', () => {
  function makeExporter(fetchImpl: typeof fetch, endpoint = 'http://localhost:3000/api/public/otel/v1/traces') {
    return new HttpOtlpExporter({ endpoint, fetchImpl, timeoutMs: 5000 });
  }

  it('207 + errors 非空 → ok=false，解析出 errors（假成功 bug 防护）', async () => {
    const captured: { url: string; init: RequestInit }[] = [];
    const exporter = makeExporter((async (url, init) => {
      captured.push({ url: String(url), init: init ?? {} });
      return fakeResponse(207, {
        errors: [{ code: 'INVALID_ARGUMENT', message: 'spanId not hex', traceId: 'tr-1', spanId: 'tc-1' }],
      });
    }) as typeof fetch);

    const result = await exporter.exportTraces(events());
    expect(result.status).toBe(207);
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([
      { code: 'INVALID_ARGUMENT', message: 'spanId not hex', traceId: 'tr-1', spanId: 'tc-1' },
    ]);
  });

  it('207 + errors 空数组 → ok=true（Langfuse 成功也返回 207）', async () => {
    const exporter = makeExporter((async () => fakeResponse(207, { errors: [], successes: [{ id: 'x' }] })) as typeof fetch);
    const result = await exporter.exportTraces(events());
    expect(result.status).toBe(207);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('200 → ok=true；500 → ok=false 带状态码', async () => {
    const ok = await makeExporter((async () => fakeResponse(200, {})) as typeof fetch).exportTraces(events());
    expect(ok.ok).toBe(true);

    const bad = await makeExporter((async () => fakeResponse(500, {})) as typeof fetch).exportTraces(events());
    expect(bad.ok).toBe(false);
    expect(bad.status).toBe(500);
    expect(bad.errors[0]!.code).toBe(500);
  });

  it('网络异常 → ok=false, status=0', async () => {
    const exporter = makeExporter((async () => {
      throw new Error('ECONNREFUSED');
    }) as typeof fetch);
    const result = await exporter.exportTraces(events());
    expect(result.ok).toBe(false);
    expect(result.status).toBe(0);
    expect(result.errors[0]!.message).toContain('ECONNREFUSED');
  });

  it('请求头带 x-langfuse-ingestion-version: 4 与 content-type，body 为合法 OTLP JSON', async () => {
    let capturedInit: RequestInit | undefined;
    const exporter = makeExporter((async (_url, init) => {
      capturedInit = init ?? {};
      return fakeResponse(207, { errors: [] });
    }) as typeof fetch);

    await exporter.exportTraces(events());

    const headers = capturedInit!.headers as Record<string, string>;
    expect(headers['x-langfuse-ingestion-version']).toBe(LANGFUSE_INGESTION_VERSION);
    expect(headers['content-type']).toBe('application/json');
    const body = JSON.parse(String(capturedInit!.body)) as { resourceSpans: unknown[] };
    expect(body.resourceSpans).toHaveLength(1);
  });

  it('authToken → Authorization: Bearer 头', async () => {
    let capturedInit: RequestInit | undefined;
    const exporter = new HttpOtlpExporter({
      endpoint: 'http://localhost:3000/api/public/otel/v1/traces',
      authToken: 'pk-lf-xxx:sk-lf-yyy',
      fetchImpl: (async (_url, init) => {
        capturedInit = init ?? {};
        return fakeResponse(200, {});
      }) as typeof fetch,
    });
    await exporter.exportTraces(events());
    expect((capturedInit!.headers as Record<string, string>).authorization).toBe(
      'Bearer pk-lf-xxx:sk-lf-yyy',
    );
  });
});
