/**
 * @dlc/api — Fastify 控制面（应用层组合根，B3）。
 *
 * 职责：
 *  - 组合根装配（src/compose.ts）：把 P1~P5 + P7 各模块真实实现按依赖倒置接线，
 *    输出 { flowEngine, artifactStore, configService, observability, toolExecutor }。
 *  - Fastify HTTP 控制面（src/app.ts）：Dashboard 数据协议（pipeline.json，契约#6）、
 *    写命令窄入口（start / decisions / retry，requestId 断言 AT-5）、产物 put/resolve、
 *    业务状态一律 200 业务体（AT-6，src/http-mapping.ts）。
 *
 * 架构红线：api 是组合根（唯一可 import 全部 orc-* + observability + contracts 的出口）；
 * 不 import 其他组合根（worker）；真实边车 HTTP 客户端 / 真实 Temporal worker 留集成阶段。
 */

export const PACKAGE_NAME = '@dlc/api';
export const PACKAGE_VERSION = '0.1.0';

// 组合根装配
export {
  assemble,
  MockToolExecutor,
  MOCK_SUCCESS_RESULT,
  type AssembleOptions,
  type ComposedRuntime,
} from './compose.js';

// B3 内存 HookRuntime（M-HOOK-01 接缝实现：gate:l1/l2/l3 + lint + coverage + pre:upstream，
// compose 注入 flowEngineOptions.hookRuntime；也可独立复用/扩展）。
export { InMemoryHookRuntime, type StageHookLike } from './hook-runtime.js';

// M-TOOL-01 真实边车 HTTP 客户端（P6 I3-1）：SidecarHttpClient 实现 ToolExecutor 接缝。
// 实现已下沉到共享包 @dlc/tool-client（api/worker 两组合根共用），此处 re-export 保持
// @dlc/api 对外 API 兼容（下游 import 路径不变）。
export {
  SidecarHttpClient,
  SidecarHttpError,
  SidecarProtocolError,
  type SidecarClientOptions,
} from '@dlc/tool-client';

// Fastify HTTP 控制面
export { buildApp, ApiResourceNotFoundError, type AppDeps, type BuildAppOptions } from './app.js';

// Phase 4 应用层限流（@fastify/rate-limit：写命令严格 / 读宽松，MVP key=IP）
export {
  DEFAULT_READ_RATE_LIMIT,
  DEFAULT_WRITE_RATE_LIMIT,
  type RateLimitOptions,
} from './app.js';

// AT-6 HTTP 映射
export { stageStatusToHttp } from './http-mapping.js';

// 路由 JSON Schema（校验失败 → Fastify 400）
export {
  paramsSchema,
  submitDecisionBodySchema,
  retryStageBodySchema,
  artifactPutBodySchema,
} from './schemas.js';
