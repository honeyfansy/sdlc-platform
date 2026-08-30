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
 *
 * 注意：server 是生产/本地 listen 入口，业务数据（用户/团队/需求）强制落 Postgres，
 * 不回退 InMemory（InMemory 仅用于单元测试，避免忘配 DATABASE_URL 静默丢数据）。
 */
import { assemble } from './compose.js';
import { buildApp } from './app.js';

const DEFAULT_DATABASE_URL = 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';
const sidecarBaseUrl = process.env.DLC_SIDECAR_BASE;
const databaseUrl = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;

const runtime = await assemble({
  ...(sidecarBaseUrl ? { sidecarBaseUrl } : {}),
  databaseUrl,
});
const app = buildApp(runtime);

try {
  await app.listen({ port, host });
  console.log(`[@dlc/api] listening on http://${host}:${port}`);
} catch (err) {
  console.error('[@dlc/api] failed to start:', err);
  process.exit(1);
}
