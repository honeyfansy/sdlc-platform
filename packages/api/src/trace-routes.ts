/**
 * ADR-015 P1 可见性 — trace 只读查询 + 实时流（SSE）。
 *
 * 数据源 = ObservabilityImpl.readEvents()（内存缓冲 + 已落盘 JSONL 合并，只读旁路）。
 *   GET /api/v1/traces?projectId=&stageId=&runId=&since=&limit= → { items, count }
 *   GET /api/v1/traces/stream?projectId=&stageId=&runId=&since= → text/event-stream
 *     event: trace  data: <TraceEvent JSON>   （按 spanId 游标增量推送，不重不漏）
 *     : keep-alive                            （每 15s 心跳注释，防代理断链）
 *
 * 旁路原则：只读；observability 不可用/抛错 → 空数组或仅保活，不写任何状态、不阻塞主流程。
 * 边界：跨进程部署时能否看到 worker 事件取决于 API 与 worker 是否共享同一事件目录/存储
 * （当前 FileJsonlSink 读各自 events 目录；共享卷部署下 API 可读到 worker JSONL）。
 */
import type { FastifyInstance } from 'fastify';
import type { TraceEvent } from '@dlc/contracts';
import type { Observability } from '@dlc/contracts-internal';

export interface TraceRoutesDeps {
  observability: Observability;
  /** SSE 轮询间隔（毫秒），默认 1000；测试可调小。 */
  streamPollIntervalMs?: number;
}

interface TraceObservabilityView {
  readEvents?: () => Promise<TraceEvent[]>;
}

interface TraceQuery {
  projectId?: string;
  stageId?: string;
  runId?: string;
  since?: string;
}

function filterEvents(events: TraceEvent[], q: TraceQuery): TraceEvent[] {
  return events.filter((e) => {
    if (q.projectId && e.projectId !== q.projectId) return false;
    if (q.stageId && e.stageId !== q.stageId) return false;
    if (q.runId && e.runId !== q.runId) return false;
    if (q.since && e.timestamp < q.since) return false;
    return true;
  });
}

export function registerTraceRoutes(app: FastifyInstance, deps: TraceRoutesDeps): void {
  const obs = deps.observability as unknown as TraceObservabilityView;
  const pollIntervalMs = deps.streamPollIntervalMs ?? 1000;

  const readEvents = async (): Promise<TraceEvent[]> => {
    if (typeof obs.readEvents !== 'function') return [];
    try {
      return await obs.readEvents();
    } catch {
      return [];
    }
  };

  app.get<{ Querystring: TraceQuery & { limit?: string } }>('/api/v1/traces', async ({ query }) => {
    const parsedLimit = Number(query.limit);
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(1000, Math.floor(parsedLimit)) : 200;
    const filtered = filterEvents(await readEvents(), query);
    // 只读视图：按时间升序（同时间保持原序），取最近 limit 条。
    const sorted = filtered
      .map((event, index) => ({ event, index }))
      .sort((a, b) =>
        a.event.timestamp === b.event.timestamp
          ? a.index - b.index
          : a.event.timestamp < b.event.timestamp
            ? -1
            : 1,
      )
      .map((x) => x.event);
    const items = sorted.slice(-limit);
    return { items, count: items.length, total: sorted.length };
  });

  app.get<{ Querystring: TraceQuery }>('/api/v1/traces/stream', async (request, reply) => {
    const q = request.query;
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    reply.raw.write(': connected\n\n');
    if (typeof (reply.raw as { flushHeaders?: () => void }).flushHeaders === 'function') {
      (reply.raw as { flushHeaders: () => void }).flushHeaders();
    }

    const sent = new Set<string>();
    let closed = false;
    let polling = false;
    let lastKeepAlive = Date.now();

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      try {
        reply.raw.end();
      } catch {
        // 已断开
      }
    };
    request.raw.on('close', cleanup);
    reply.raw.on('error', cleanup);

    const tick = async (): Promise<void> => {
      if (closed || polling) return;
      polling = true;
      try {
        const events = filterEvents(await readEvents(), q);
        for (const event of events) {
          if (closed) break;
          const key = event.spanId;
          if (sent.has(key)) continue;
          sent.add(key);
          reply.raw.write(`event: trace\ndata: ${JSON.stringify(event)}\n\n`);
        }
        if (!closed && Date.now() - lastKeepAlive >= 15000) {
          lastKeepAlive = Date.now();
          reply.raw.write(': keep-alive\n\n');
        }
      } finally {
        polling = false;
      }
    };
    const timer = setInterval(() => void tick(), pollIntervalMs);
    void tick();
  });
}
