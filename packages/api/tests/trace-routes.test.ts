/**
 * ADR-015 P1 可见性：trace 只读查询 + SSE 实时流。
 */
import { describe, expect, it } from 'vitest';
import type { TraceEvent } from '@dlc/contracts';
import { assemble, buildApp, type ComposedRuntime } from '../src/index.js';

function event(overrides: Partial<TraceEvent> & { spanId: string; timestamp: string }): TraceEvent {
  return {
    traceId: 'a'.repeat(32),
    type: 'lifecycle',
    ...overrides,
  } as TraceEvent;
}

async function harness(): Promise<{ app: Awaited<ReturnType<typeof buildApp>>; runtime: ComposedRuntime }> {
  const runtime = await assemble();
  const app = await buildApp(runtime);
  return { app, runtime };
}

describe('GET /api/v1/traces', () => {
  it('按 projectId/stageId/runId 过滤，时间升序，limit 取最近 N 条', async () => {
    const { app, runtime } = await harness();
    await runtime.observability.emit(
      event({ spanId: 's1', timestamp: '2026-12-18T10:00:00.000Z', projectId: 'trace-routes-p1', stageId: 'develop' }),
    );
    await runtime.observability.emit(
      event({ spanId: 's2', timestamp: '2026-12-18T10:00:02.000Z', projectId: 'trace-routes-p1', stageId: 'develop', runId: 'r1' }),
    );
    await runtime.observability.emit(
      event({ spanId: 's3', timestamp: '2026-12-18T10:00:01.000Z', projectId: 'trace-routes-p2', stageId: 'develop' }),
    );

    const res = await app.inject({ method: 'GET', url: '/api/v1/traces?projectId=trace-routes-p1' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { items: TraceEvent[]; count: number; total: number };
    expect(body.total).toBe(2);
    expect(body.items.map((e) => e.spanId)).toEqual(['s1', 's2']);

    const filtered = await app.inject({ method: 'GET', url: '/api/v1/traces?projectId=trace-routes-p1&runId=r1&limit=1' });
    expect(filtered.json().items.map((e: TraceEvent) => e.spanId)).toEqual(['s2']);

    const since = await app.inject({ method: 'GET', url: '/api/v1/traces?projectId=trace-routes-p1&since=2026-12-18T10:00:02.000Z' });
    expect(since.json().items.map((e: TraceEvent) => e.spanId)).toEqual(['s2']);
    await app.close();
  }, 15000);
});

describe('GET /api/v1/traces/stream (SSE)', () => {
  it('按 spanId 游标增量推送新事件，不重复推旧事件', async () => {
    const { app, runtime } = await harness();
    await runtime.observability.emit(
      event({ spanId: 'old', timestamp: '2026-12-18T10:00:00.000Z', projectId: 'trace-routes-p1' }),
    );
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const controller = new AbortController();
    const res = await fetch(`${address}/api/v1/traces/stream?projectId=trace-routes-p1`, { signal: controller.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const readUntil = async (needle: string, timeoutMs = 3000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!text.includes(needle)) {
        if (Date.now() > deadline) throw new Error(`SSE 超时，未收到 ${needle}；已收：${text.slice(-300)}`);
        const next = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('read timeout')), timeoutMs)),
        ]);
        if (next.done) break;
        text += decoder.decode(next.value, { stream: true });
      }
    };
    await readUntil('data: {"traceId"');
    expect(text).toContain('"spanId":"old"');

    await runtime.observability.emit(
      event({ spanId: 'new', timestamp: '2026-12-18T10:00:05.000Z', projectId: 'trace-routes-p1' }),
    );
    await readUntil('"spanId":"new"');
    // 轮询若干周期后旧事件不应重复推送
    await new Promise((r) => setTimeout(r, 400));
    const countOld = text.split('"spanId":"old"').length - 1;
    const countNew = text.split('"spanId":"new"').length - 1;
    expect(countOld).toBe(1);
    expect(countNew).toBe(1);
    controller.abort();
    await app.close();
  }, 10000);
});
