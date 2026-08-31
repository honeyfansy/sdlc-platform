/**
 * api 进程内 HTTP 流量指标（Phase 3 弹性伸缩采集源，deployment-architecture.md §5.2）。
 *
 * 提供 QPS（1 分钟滑动窗口）、in-flight、按路由计数/平均延迟的采集端点：
 *   GET /api/v1/metrics/http
 * 供 Prometheus 抓取 → prometheus-adapter → api HPA
 * （deploy/k8s/hpa-example.yaml 的 api 扩容指标；阈值见 deploy/SCALING.md §3）。
 *
 * 为什么需要它：既有 `GET /api/v1/health` 只回 {ok, service}（无 QPS），
 * `/api/v1/metrics/*` 是业务聚合（BHS/门禁/失败模式），都不是 HTTP 流量指标。
 * 本模块补齐「QPS + in-flight + 延迟」而不引入任何新依赖（Fastify hook 计数）。
 *
 * 零契约变更：只读计数，不改任何既有端点响应体；`/api/v1/health` 与
 * `/api/v1/metrics/*` 自身不计数（健康检查/指标抓取不构成业务 QPS）。
 * p99 延迟建议从网关（nginx ingress request_duration）采集，本端点给出 avgMs 近似。
 */
import type { FastifyInstance } from 'fastify';

export interface RouteTraffic {
  count: number;
  errors: number;
  totalMs: number;
}

export interface HttpTrafficSnapshot {
  /** 进程启动时间（UTC ISO）。 */
  since: string;
  /** 累计业务请求数（不含 health/metrics 自身）。 */
  totalRequests: number;
  /** 当前 in-flight 请求数。 */
  inFlight: number;
  /** 峰值 in-flight（压测标定容量参考）。 */
  peakInFlight: number;
  /** 1 分钟滑动窗口 QPS 估算（进程内时钟，近似值）。 */
  qps1m: number;
  /** 按路由聚合：count / errors / avgMs（p99 建议从网关采集，见 SCALING.md）。 */
  byRoute: Record<string, RouteTraffic & { avgMs: number }>;
}

const DEFAULT_WINDOW_MS = 60_000;
/** 不构成业务 QPS 的路径前缀（健康检查 + 指标抓取自身）。 */
const EXCLUDED_PREFIXES = ['/api/v1/metrics/', '/api/v1/health'];

/**
 * 注册 HTTP 流量计数（onRequest/onResponse hook）与 GET /api/v1/metrics/http 端点。
 * 在 buildApp 内调用（app.ts）；多次调用会各自独立计数，正常只注册一次。
 */
export function registerHttpTrafficMetrics(
  app: FastifyInstance,
  options: { windowMs?: number } = {},
): void {
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const since = new Date().toISOString();
  let totalRequests = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  /** qps1m 滑动窗口的时间戳缓冲（先进先出，读时裁剪）。 */
  const windowStarts: number[] = [];
  const byRoute = new Map<string, RouteTraffic>();
  /** onRequest → onResponse 的请求开始时间（WeakMap，不污染 request 对象）。 */
  const startTimes = new WeakMap<object, number>();

  const isExcluded = (url: string): boolean => {
    const path = url.split('?')[0] ?? '';
    return EXCLUDED_PREFIXES.some((prefix) => path.startsWith(prefix));
  };

  app.addHook('onRequest', async (request) => {
    const url = request.url ?? '';
    if (isExcluded(url)) return;
    inFlight += 1;
    if (inFlight > peakInFlight) peakInFlight = inFlight;
    startTimes.set(request, Date.now());
  });

  app.addHook('onResponse', async (request, reply) => {
    const url = request.url ?? '';
    if (isExcluded(url)) return;
    inFlight -= 1;
    if (inFlight < 0) inFlight = 0;
    totalRequests += 1;

    const start = startTimes.get(request);
    const durationMs = start !== undefined ? Date.now() - start : 0;
    // routeOptions.url = 路由模板（如 /api/v1/projects/:projectId/pipeline）；
    // 未匹配路由（404）时回退原始 path。
    const route = request.routeOptions.url ?? url.split('?')[0] ?? '';
    const bucket = byRoute.get(route) ?? { count: 0, errors: 0, totalMs: 0 };
    bucket.count += 1;
    bucket.totalMs += durationMs;
    if (reply.statusCode >= 500) bucket.errors += 1;
    byRoute.set(route, bucket);

    const now = Date.now();
    windowStarts.push(now);
    while (windowStarts.length > 0) {
      const oldest = windowStarts[0];
      if (oldest === undefined || now - oldest <= windowMs) break;
      windowStarts.shift();
    }
  });

  app.get('/api/v1/metrics/http', async (): Promise<HttpTrafficSnapshot> => {
    const byRouteOut: Record<string, RouteTraffic & { avgMs: number }> = {};
    for (const [route, t] of byRoute) {
      byRouteOut[route] = {
        count: t.count,
        errors: t.errors,
        totalMs: t.totalMs,
        avgMs: t.count > 0 ? Math.round(t.totalMs / t.count) : 0,
      };
    }
    return {
      since,
      totalRequests,
      inFlight,
      peakInFlight,
      qps1m: Math.round((windowStarts.length / (windowMs / 1000)) * 100) / 100,
      byRoute: byRouteOut,
    };
  });
}
