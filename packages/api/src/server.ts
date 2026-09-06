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
 *   DLC_KNOWLEDGE_IMPL        知识库实现（缺省未设 → 走 compose 默认：按 DATABASE_URL 的 pool
 *                             接 PostgresKnowledgeLibrary；'http' → 注入 HttpKnowledgeLibrary 远端实现）
 *   DLC_KNOWLEDGE_HTTP_BASE   远端知识库 baseUrl（DLC_KNOWLEDGE_IMPL=http 时必填，缺失即 fail fast）
 *   DLC_KNOWLEDGE_HTTP_TOKEN  远端知识库 Bearer token（可选，DLC_KNOWLEDGE_IMPL=http 时生效）
 *   DLC_KNOWLEDGE_HTTP_SPACES 按 space 分流清单（逗号分隔，如 flight,hotel；仅 DLC_KNOWLEDGE_IMPL=http
 *                             生效）：清单内 space → HttpKnowledgeLibrary 远端（共用一个 http 实例，
 *                             space 随 entry/writeBack/filter 透传远端），其余 space（含平台级
 *                             dlc-learning 学习闭环，见 quality-archive submitOptimization）→
 *                             PostgresKnowledgeLibrary fallback（RoutingKnowledgeLibrary 注入）。
 *                             未设/空 → 全 space 走 http（等同该变量引入前行为）。
 *                             dlc-learning 恒不参与 team 路由：即便列入清单也会被剥离并告警，固定走
 *                             fallback —— 平台学习闭环不随团队路由漂移。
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
import {
  HttpKnowledgeLibrary,
  PostgresKnowledgeLibrary,
  RoutingKnowledgeLibrary,
  type KnowledgeLibrary,
} from '@dlc/knowledge-base';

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

// 知识库实现注入（三选一 + 按 space 分流；其余 assemble 参数不变）：
//   - DLC_KNOWLEDGE_IMPL 未设（缺省）→ 不传 knowledgeLibrary，compose 按 databaseUrl(pool)
//     存在与否自动走 PostgresKnowledgeLibrary / InMemoryKnowledgeLibrary（生产 server 恒有 pool → Postgres）；
//   - DLC_KNOWLEDGE_IMPL=http → 注入 HttpKnowledgeLibrary（远端知识库，KnowledgeLibrary 同接口，
//     契约骨架见 @dlc/knowledge-base http-knowledge-library.ts），需配 DLC_KNOWLEDGE_HTTP_BASE
//     （缺失即 fail fast 退出，防静默回退到本地库）；DLC_KNOWLEDGE_HTTP_TOKEN 可选 → Bearer 鉴权；
//   - DLC_KNOWLEDGE_HTTP_SPACES（仅 impl=http 生效）→ 按 space 分流：清单内 space 走远端 http
//     （共用一个 http 实例 —— space 由各方法的 entry/writeBack/list filter 透传远端，实例无
//     space 状态，可安全共享；若未来远端需按 space 分不同 baseUrl 再改为每 space 一实例），
//     其余 space 走 RoutingKnowledgeLibrary.fallback（PostgresKnowledgeLibrary，server 恒有
//     databaseUrl）。平台级空间 dlc-learning（quality-archive 学习闭环写回）恒剥离出清单走
//     fallback，保证平台学习不随 team 路由漂移。
const knowledgeImpl = process.env.DLC_KNOWLEDGE_IMPL;
const knowledgeHttpBase = process.env.DLC_KNOWLEDGE_HTTP_BASE;
const knowledgeHttpToken = process.env.DLC_KNOWLEDGE_HTTP_TOKEN;
// 逗号分隔 → trim → 去空；'dlc-learning' 恒不参与 team 路由（平台级空间固定走 fallback）。
const configuredHttpSpaces = (process.env.DLC_KNOWLEDGE_HTTP_SPACES ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s !== '');
const pinnedToFallback = configuredHttpSpaces.includes('dlc-learning');
const knowledgeHttpSpaces = configuredHttpSpaces.filter((s) => s !== 'dlc-learning');
let knowledgeLibrary: KnowledgeLibrary | undefined;
if (knowledgeImpl === 'http') {
  if (knowledgeHttpBase === undefined || knowledgeHttpBase.trim() === '') {
    console.error(
      '[@dlc/api] DLC_KNOWLEDGE_IMPL=http 时必须设置 DLC_KNOWLEDGE_HTTP_BASE（远端知识库地址）',
    );
    process.exit(1);
  }
  if (pinnedToFallback) {
    console.warn(
      '[@dlc/api] DLC_KNOWLEDGE_HTTP_SPACES 含 dlc-learning：平台级学习闭环固定走 fallback，已从远端路由剥离',
    );
  }
  const httpLibrary = new HttpKnowledgeLibrary({
    baseUrl: knowledgeHttpBase,
    ...(knowledgeHttpToken !== undefined ? { token: knowledgeHttpToken } : {}),
  });
  if (knowledgeHttpSpaces.length === 0) {
    // 未配置分流清单 → 单 http 实例整体注入（等同 DLC_KNOWLEDGE_HTTP_SPACES 引入前行为）
    knowledgeLibrary = httpLibrary;
  } else {
    // 按 space 分流：SPACES 内 space → http；其余（含 dlc-learning）→ Postgres fallback
    knowledgeLibrary = new RoutingKnowledgeLibrary({
      routes: knowledgeHttpSpaces.map((space) => ({ space, library: httpLibrary })),
      fallback: new PostgresKnowledgeLibrary({ connectionString: databaseUrl }),
    });
  }
} else if (configuredHttpSpaces.length > 0) {
  console.warn(
    '[@dlc/api] DLC_KNOWLEDGE_HTTP_SPACES 仅在 DLC_KNOWLEDGE_IMPL=http 时生效（当前未设，已忽略）',
  );
}

const runtime = await assemble({
  ...(sidecarBaseUrl ? { sidecarBaseUrl } : {}),
  databaseUrl,
  gateManualStages: true, // 阶段 2 门控调度：manual 阶段等上传文档 + transitionStage 手动流转
  sessionSecret,
  ...(knowledgeLibrary !== undefined ? { knowledgeLibrary } : {}),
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
