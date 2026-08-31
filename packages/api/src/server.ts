/**
 * @dlc/api 进程入口（生产/本地 listen 入口）。
 *
 * 组合根装配 → buildApp → listen。测试走 app.inject 不经过本入口；
 * 容器部署 CMD = `node dist/server.js`（见 部署-测试环境-docker-compose.md §3.5①）。
 *
 * env：
 *   PORT            监听端口（默认 3000）
 *   HOST            绑定地址（默认 0.0.0.0）
 *   DLC_SIDECAR_BASE 边车地址（缺省用 MockToolExecutor，不隐式联网）
 *   DATABASE_URL     Postgres 连接串（缺省走本地开发默认串；生产必须显式注入）
 *   DLC_TEMPORAL_ADDRESS     Temporal frontend gRPC 地址（#3：同时配置 address+taskQueue 时
 *                            flowEngine 切 Temporal 模式，用真实 Temporal client 启 workflow）
 *   DLC_TEMPORAL_TASK_QUEUE  workflow 所在 taskQueue（与 worker 注册一致）
 *   DLC_TEMPORAL_NAMESPACE   namespace（缺省 'default'）
 *
 * 注意：server 是生产/本地 listen 入口，业务数据（用户/团队/需求）强制落 Postgres，
 * 不回退 InMemory（InMemory 仅用于单元测试，避免忘配 DATABASE_URL 静默丢数据）。
 */
import { assemble } from './compose.js';
import { buildApp } from './app.js';

const DEFAULT_DATABASE_URL = 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';
// #1 真 AI 默认：缺省接真实 sidecar（OpenHands 执行体），DLC_SIDECAR_BASE 显式覆盖；设空串或 DLC_SIDECAR_BASE= 可回退 mock。
const sidecarBaseUrl = process.env.DLC_SIDECAR_BASE ?? 'http://localhost:8000';
const databaseUrl = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
// #3 Temporal 统一：DLC_TEMPORAL_ADDRESS + DLC_TEMPORAL_TASK_QUEUE 同时配置 → 组合根走 Temporal 模式。
const temporalAddress = process.env.DLC_TEMPORAL_ADDRESS;
const temporalTaskQueue = process.env.DLC_TEMPORAL_TASK_QUEUE;
const temporalNamespace = process.env.DLC_TEMPORAL_NAMESPACE;

const runtime = await assemble({
  ...(sidecarBaseUrl ? { sidecarBaseUrl } : {}),
  databaseUrl,
  gateManualStages: true, // 阶段 2 门控调度：manual 阶段等上传文档 + transitionStage 手动流转
  ...(temporalAddress !== undefined && temporalTaskQueue !== undefined
    ? {
        temporal: {
          address: temporalAddress,
          taskQueue: temporalTaskQueue,
          ...(temporalNamespace !== undefined ? { namespace: temporalNamespace } : {}),
        },
      }
    : {}),
});
// 生产/本地 listen 开启结构化请求日志（pino），便于排查；测试走 buildApp 默认静默。
const app = buildApp(runtime, { logger: true });

try {
  await app.listen({ port, host });
  console.log(`[@dlc/api] listening on http://${host}:${port}`);
} catch (err) {
  console.error('[@dlc/api] failed to start:', err);
  process.exit(1);
}

// 优雅退出：冲刷观测缓冲（事件落盘 + OTLP 上报）后关闭，防退出丢观测事件。
async function shutdown(signal: string): Promise<void> {
  app.log.info({ signal }, 'shutting down');
  try {
    await runtime.observability.flush();
  } catch (err) {
    app.log.error({ err }, 'observability flush failed during shutdown');
  }
  await app.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
