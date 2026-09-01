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
 *   DLC_TEMPORAL_ADDRESS     Temporal frontend gRPC 地址（缺省 localhost:7233；仅显式设空串
 *                            DLC_TEMPORAL_ADDRESS= 回退内存模式 —— 单机开发/无 Temporal server）
 *   DLC_TEMPORAL_TASK_QUEUE  workflow 所在 taskQueue（缺省 dlc-task-queue，与 @dlc/worker 注册
 *                            的 TEMPORAL_TASK_QUEUE 对齐，见 packages/worker/src/server.ts）
 *   DLC_TEMPORAL_NAMESPACE   namespace（缺省 'default'）
 *
 * 生产默认 Temporal 模式（Phase 1）：无状态、可横向扩展 —— 多副本 api 共享同一 Temporal + Postgres，
 * workflow 状态在 Temporal history（durable execution），断点续跑/防双跑由 Temporal 保证；
 * 内存模式（FlowEngineImpl）仅测试/单机开发。装配时要求 worker 侧已起对应 Temporal worker
 * （同 taskQueue）消费 workflow 任务，部署顺序：先起 worker 再起 api（见 deployment-architecture.md）。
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
// #3 Temporal 统一（Phase 1 默认）：生产默认走 Temporal 模式（无状态、可横向扩展）。
// DLC_TEMPORAL_ADDRESS 缺省 localhost:7233、DLC_TEMPORAL_TASK_QUEUE 缺省 dlc-task-queue
// （与 worker 的 TEMPORAL_TASK_QUEUE 默认对齐）；仅 DLC_TEMPORAL_ADDRESS 显式设空串
// （DLC_TEMPORAL_ADDRESS=）回退内存模式 —— 单机开发/无 Temporal server 时用。
const temporalAddress = process.env.DLC_TEMPORAL_ADDRESS ?? 'localhost:7233';
const temporalTaskQueue = process.env.DLC_TEMPORAL_TASK_QUEUE || 'dlc-task-queue';
const temporalNamespace = process.env.DLC_TEMPORAL_NAMESPACE;
// 会话签名密钥：生产强制显式注入（缺省即抛错退出，防默认密钥泄密）；开发缺省用占位密钥。
const sessionSecret = process.env.DLC_SESSION_SECRET ?? 'dev-secret-change-me';
if (process.env.NODE_ENV === 'production' && !process.env.DLC_SESSION_SECRET) {
  console.error('[@dlc/api] 生产环境必须设置 DLC_SESSION_SECRET 环境变量');
  process.exit(1);
}

const runtime = await assemble({
  ...(sidecarBaseUrl ? { sidecarBaseUrl } : {}),
  databaseUrl,
  gateManualStages: true, // 阶段 2 门控调度：manual 阶段等上传文档 + transitionStage 手动流转
  sessionSecret,
  ...(temporalAddress !== ''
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
const app = await buildApp(runtime, { logger: true });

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
