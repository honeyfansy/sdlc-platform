/**
 * @dlc/api — Fastify HTTP 控制面（M-APP-01 读 / M-APP-02 写）。
 *
 * 路由清单（架构报告 §4.2 I-23~I-27 应用化 + MVP 产物测试入口）：
 *   GET  /api/v1/health                        → {ok:true, service:'@dlc/api'}（I-24 简版）
 *   GET  /api/v1/projects/:projectId/pipeline  → flowEngine.getPipeline（pipeline.json 单真相，I-23；
 *                                                未启动项目 → 404）
 *   GET  /api/v1/projects/:projectId/running   → {running: flowEngine.isRunning(projectId)}
 *   POST /api/v1/projects/:projectId/start     → flowEngine.start（二次 start → alreadyRunning=true，
 *                                                REJECT_DUPLICATE 防双跑 I-08）
 *   POST /api/v1/stages/:stageId/decisions     → flowEngine.submitDecision（I-25，body=SubmitDecisionInput）
 *   POST /api/v1/stages/:stageId/retry         → flowEngine.retryStage（I-26，body=RetryStageSignal）
 *   POST /api/v1/artifacts                     → artifactStore.put（MVP 测试写入入口，返回存储后 ArtifactRef）
 *   GET  /api/v1/artifacts/:artifactId         → artifactStore.resolve（I-27；查不到 → 404）
 *   GET  /api/v1/metrics/summary|bhs|gates|failure-modes → G-06 度量看板 v1 只读聚合（metrics-routes.ts）
 *   GET  /api/v1/metrics/http → Phase 3 弹性伸缩采集：QPS/in-flight/按路由延迟（http-metrics.ts）
 *   GET/POST /api/v1/prompts（含 by-stage/:stageId、:id）→ G-20 模板库（prompt-routes.ts，WBS 3.6/5.4）
 *
 * AT-5/AT-6 映射：
 *  - 业务状态（SUCCESS/FAILED/GATE_BLOCKED/NEEDS_REVIEW 及 StageState 7 态）一律 200 业务体
 *    （见 http-mapping.ts；GATE_BLOCKED 不映射 4xx，结构性满足 QC-05 不自动重试）；
 *  - 非 2xx 仅用于协议/校验层：请求体 schema 校验失败 → 400（Fastify）；AT-5 requestId 格式非法
 *    → 422（assertRequestId，FR-01）；未启动项目/未知阶段/产物不存在 → 404；状态守卫冲突 → 409；
 *    Phase 4 限流超限 → 429 + Retry-After（@fastify/rate-limit，写命令 30/min/IP、读 300/min/IP）。
 *  - 写命令（decisions/retry）在路由层调用 assertRequestId 做运行时防线（AT-5 双保险）。
 */
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { assertRequestId } from '@dlc/contracts';
import type { ArtifactRef } from '@dlc/contracts';
import type {
  AbortPipelineCommand,
  ArtifactPutInput,
  ArtifactStore,
  CancelStageCommand,
  ConfigService,
  Observability,
  RetryStageSignal,
  SubmitDecisionInput,
  TransitionStageInput,
} from '@dlc/contracts-internal';
import { StageNotFoundError, StateGuardError, WorkflowNotFoundError } from '@dlc/orc-flow';
import type { AuditRepository, ValidationHistory } from '@dlc/orc-flow';
import type { EngineRuntime } from './compose.js';
import { registerValidationHistoryRoutes } from './validation-history-routes.js';
import {
  artifactPutBodySchema,
  paramsSchema,
  abortPipelineBodySchema,
  cancelStageBodySchema,
  steerStageBodySchema,
  retryStageBodySchema,
  submitDecisionBodySchema,
  transitionStageBodySchema,
} from './schemas.js';
import type { OrgRepository } from '@dlc/org';
import type { AuthorizeRepository } from '@dlc/authorize';
import type {
  GateProfileBindingRepository,
  GateProfileRepository,
  TemplateRepository,
} from '@dlc/orc-config';
import type { PromptLibrary } from '@dlc/prompt-library';
import type { KnowledgeLibrary, RetrievalProvider } from '@dlc/knowledge-base';
import type { RequirementLearningArchive } from '@dlc/quality-archive';
import type { InMemoryAgentProfileStore } from './agent-profile-store.js';
import { registerOrgRoutes } from './org-routes.js';
import { registerAuthorizeRoutes } from './authorize-routes.js';
import { registerDingtalkRoutes } from './dingtalk.js';
import { registerDingtalkSyncRoutes } from './dingtalk-sync.js';
import { registerMetricsRoutes } from './metrics-routes.js';
import { registerTraceRoutes } from './trace-routes.js';
import { registerAgentProfileRoutes } from './agent-profile-routes.js';
import { registerHttpTrafficMetrics } from './http-metrics.js';
import { registerPromptRoutes } from './prompt-routes.js';
import { registerTeamCheckRoutes } from './team-check-routes.js';
import type { TeamCheckService } from './team-checks.js';
import { registerKnowledgeRoutes } from './knowledge-routes.js';
import { registerApprovalRoutes } from './approval-routes.js';
import { registerStageDocumentRoutes } from './stage-document-routes.js';
import { registerLearningRoutes } from './learning-routes.js';
import { registerGateProfileRoutes } from './gate-profile-routes.js';
import { registerAuth } from './auth-hook.js';

/** 路由注入的装配结果（来自 compose.assemble()）。 */
export interface AppDeps {
  flowEngine: EngineRuntime;
  artifactStore: ArtifactStore;
  configService: ConfigService;
  observability: Observability;
  org: OrgRepository;
  /** 权限服务仓储（阶段 5：space/policy/grant 管理 API；可选以保持现有测试构造兼容）。 */
  authorize?: AuthorizeRepository;
  /** prompt 模板库（G-08 / WBS 3.6：promptRef → 模板 CRUD）。 */
  promptLibrary: PromptLibrary;
  /** 知识库（G-01 / WBS 3.3：条目 CRUD + 检索 + 写回 + 导入）。 */
  knowledgeLibrary: KnowledgeLibrary;
  /** 知识库读平面（ADR-013 D1/D3：检索 + 能力声明；可选，缺省不暴露 /capabilities）。 */
  knowledgeRetrieval?: RetrievalProvider;
  /** 质量档案（M-QA-01：BHS+成败记录 + 学习闭环按需求评估）。 */
  qualityArchive: RequirementLearningArchive;
  /** 校验历史（缺口⑤：每次校验留痕，按需求查询/diff/导出）。 */
  validationHistory: ValidationHistory;
  /** 审计仓储（Postgres 时供日志查询；测试无 pool 时 undefined）。 */
  auditRepository?: AuditRepository;
  /** flow 流程模板仓储（FlowTemplate CRUD + 发布数据源，见 org-routes.ts）。 */
  templateRepository: TemplateRepository;
  /** 门禁配置单元仓储（GateProfile：多模板复用同一套 L1/L2/L3 配置） */
  gateProfileRepository: GateProfileRepository;
  /** 模板阶段 → 门禁配置单元绑定仓储（按 template id@version + stageId 锁定） */
  gateProfileBindingRepository: GateProfileBindingRepository;
  /** 团队可写追加检查项注册表（ADR-014 D3-3；可选以保持现有测试构造兼容）。 */
  teamChecks?: TeamCheckService;
  /** 会话签名密钥（registerAuth 签发/校验 token；来自 assemble().sessionSecret）。 */
  sessionSecret: string;
  /** Agent Profile 配置存储（目录 + 默认链；内存 MVP，UI/API 读写）。 */
  agentProfileStore: InMemoryAgentProfileStore;
}

export interface BuildAppOptions {
  /** Fastify logger 开关（默认 false；测试静默，生产可开）。 */
  logger?: boolean;
  /** Phase 4 应用层限流覆盖（@fastify/rate-limit；测试注入小阈值触发 429）。 */
  rateLimit?: RateLimitOptions;
}

/** Phase 4 应用层限流配置（MVP：单实例内存计数，key=IP）。 */
export interface RateLimitOptions {
  /** 全局/读路由上限（req / timeWindow / IP；默认 300 —— pipeline/running/stage-configs/看板/度量等读路由）。 */
  max?: number;
  /** 写命令路由上限（start/decisions/retry/transition；默认 30 —— 一次 start 触发整条 AI 执行链，必须最严）。 */
  writeMax?: number;
  /** 时间窗口（@fastify/rate-limit 字符串，默认 '1 minute'）。 */
  timeWindow?: string;
}

/** Phase 4 限流默认值：读宽松 / 写严格（架构报告 §6.2 应用层分级）。 */
export const DEFAULT_READ_RATE_LIMIT = 300;
export const DEFAULT_WRITE_RATE_LIMIT = 30;

/** 产物不存在（应用层 404，与引擎 404 类错误同映射）。 */
export class ApiResourceNotFoundError extends Error {
  readonly statusCode = 404;

  constructor(message: string) {
    super(message);
    this.name = 'ApiResourceNotFoundError';
  }
}

/**
 * 构建 Fastify 应用（不监听端口；测试用 app.inject，生产用 app.listen）。
 * MVP 不打开真实端口、不起网络。
 *
 * async：限流插件（@fastify/rate-limit）通过 onRoute hook 在**路由注册时**注入
 * 每路由 onRequest 处理器——必须等插件加载完再注册路由，故显式 await register
 * （Fastify 同步调用 register 会推迟到 ready() 才加载，onRoute 将错过已注册路由）。
 */
export async function buildApp(deps: AppDeps, options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.logger ?? false });

  // =========================================================================
  // Phase 4 应用层限流（@fastify/rate-limit，MVP：内存计数，key=IP）
  // -------------------------------------------------------------------------
  // 分级（架构报告 §6.2）：
  //   - 全局/读路由：宽松（默认 300 req/min/IP）—— pipeline / running /
  //     stage-configs / 看板 / 度量 / 产物读等；
  //   - 写命令路由（start/decisions/retry/transition）：严格（默认 30 req/min/IP）
  //     —— 一次 start 触发整条 AI 执行链，必须最严；AT-5 requestId 幂等已具备，
  //     429 后安全重试（不会重复执行）。
  //     注意：per-route config 下每条写命令**各自独立计数**（@fastify/rate-limit
  //     为每个路由建独立子 store），MVP 语义 = 每命令 30 req/min/IP；
  //     跨路由共享总预算（编排入口总配额）留 Redis store 阶段（TODO 下）。
  // 429 语义：插件在抛错前已 set Retry-After 头（index.js rateLimitRequestHandler），
  // 统一错误映射 httpStatusForError 识别 statusCode=429 → 响应体走 ok:false 协议体。
  // TODO(Redis 共享计数)：多副本共享计数需换 store（@fastify/rate-limit store 选项，
  // Redis 实现）；反代后 keyGenerator 需信任 X-Forwarded-For（取首跳 IP）。
  // =========================================================================
  const rateLimitOpts = options.rateLimit ?? {};
  await app.register(rateLimit, {
    max: rateLimitOpts.max ?? DEFAULT_READ_RATE_LIMIT,
    timeWindow: rateLimitOpts.timeWindow ?? '1 minute',
  });
  const writeRateLimitMax = rateLimitOpts.writeMax ?? DEFAULT_WRITE_RATE_LIMIT;

  /** artifactId → 最新已提交 ArtifactRef（MVP 应用层索引；GET resolve 以 head 为准的完整
   *  Claim Check 路径在集成阶段由产物浏览服务补齐）。 */
  const artifactRegistry = new Map<string, ArtifactRef>();

  // =========================================================================
  // M-APP-01 读侧（状态/看板，I-23/I-24）
  // =========================================================================

  app.get('/api/v1/health', async () => ({ ok: true, service: '@dlc/api' }));

  // Phase 3 弹性伸缩：HTTP 流量指标（QPS/in-flight/按路由延迟），
  // 供 Prometheus 抓取 → prometheus-adapter → api HPA（阈值见 deploy/SCALING.md §3）。
  // 注册在 health 之后：hook 对全路由生效（health/metrics 自身不计数）。
  registerHttpTrafficMetrics(app);

  // 认证底座（Task 2 registerAuth）：decorate currentUser + requireAuth/requireGlobalAdmin。
  // 必须注册在**所有挂 requireAuth 的写路由**（start/decisions/retry/transition/artifacts）
  // 以及 registerOrgRoutes 之前 —— 这些路由在定义时即引用 app.requireAuth（preHandler），
  // 未装饰会 TypeError；org-routes 的 /auth/me 与 reassign 端点同样依赖 request.currentUser。
  registerAuth(app, { org: deps.org, secret: deps.sessionSecret });

  app.get<{ Params: { projectId: string } }>(
    '/api/v1/projects/:projectId/pipeline',
    { schema: { params: paramsSchema('projectId') } },
    async (request) => deps.flowEngine.getPipeline(request.params.projectId),
  );

  app.get<{ Params: { projectId: string } }>(
    '/api/v1/projects/:projectId/running',
    { schema: { params: paramsSchema('projectId') } },
    async (request) => ({ running: await deps.flowEngine.isRunning(request.params.projectId) }),
  );

  app.get<{ Params: { projectId: string } }>(
    '/api/v1/projects/:projectId/stage-configs',
    { schema: { params: paramsSchema('projectId') } },
    async (request) => deps.flowEngine.getStageConfigs(request.params.projectId),
  );

  // =========================================================================
  // M-APP-02 写侧（窄入口：start / 审批 Update / 重跑 Signal，I-08/I-25/I-26）
  // =========================================================================

  app.post<{ Params: { projectId: string } }>(
    '/api/v1/projects/:projectId/start',
    {
      preHandler: app.requireAuth,
      schema: { params: paramsSchema('projectId') },
      config: { rateLimit: { max: writeRateLimitMax } }, // 写命令严格限流
    },
    async (request) => deps.flowEngine.start({ projectId: request.params.projectId }),
  );

  app.post<{ Params: { stageId: string }; Body: SubmitDecisionInput }>(
    '/api/v1/stages/:stageId/decisions',
    {
      preHandler: app.requireAuth,
      schema: { params: paramsSchema('stageId'), body: submitDecisionBodySchema },
      config: { rateLimit: { max: writeRateLimitMax } }, // 写命令严格限流
    },
    async (request) => {
      // AT-5 运行时防线（展开成普通对象满足 WriteCommandLike 索引签名）
      assertRequestId({ ...request.body }, `submitDecision(${request.params.stageId})`);
      await deps.flowEngine.submitDecision(request.body);
      return { ok: true };
    },
  );

  app.post<{ Params: { stageId: string }; Body: RetryStageSignal }>(
    '/api/v1/stages/:stageId/retry',
    {
      preHandler: app.requireAuth,
      schema: { params: paramsSchema('stageId'), body: retryStageBodySchema },
      config: { rateLimit: { max: writeRateLimitMax } }, // 写命令严格限流
    },
    async (request) => {
      // AT-5 运行时防线（展开成普通对象满足 WriteCommandLike 索引签名）
      assertRequestId({ ...request.body }, `retryStage(${request.params.stageId})`);
      await deps.flowEngine.retryStage(request.body);
      return { ok: true };
    },
  );

  app.post<{ Params: { stageId: string }; Body: TransitionStageInput }>(
    '/api/v1/stages/:stageId/transition',
    {
      preHandler: app.requireAuth,
      schema: { params: paramsSchema('stageId'), body: transitionStageBodySchema },
      config: { rateLimit: { max: writeRateLimitMax } }, // 写命令严格限流
    },
    async (request) => {
      assertRequestId({ ...request.body }, `transitionStage(${request.params.stageId})`);
      await deps.flowEngine.transitionStage(request.body);
      return { ok: true };
    },
  );

  /**
   * ADR-015 P0：取消单个阶段（人止损）。
   *
   * 语义是「阶段级」：在飞执行立刻停，阶段落 failed + USER_CANCELED，下游保持 pending。
   * 之后有两条路——`retry` 重做，或 `abort` 放弃整条。与 pause 的区别：pause 是跑完不落态。
   */
  app.post<{ Params: { stageId: string }; Body: CancelStageCommand }>(
    '/api/v1/stages/:stageId/cancel',
    {
      preHandler: app.requireAuth,
      schema: { params: paramsSchema('stageId'), body: cancelStageBodySchema },
      config: { rateLimit: { max: writeRateLimitMax } }, // 写命令严格限流
    },
    async (request) => {
      assertRequestId({ ...request.body }, `cancelStage(${request.params.stageId})`);
      await deps.flowEngine.cancelStage({ ...request.body, stageId: request.params.stageId });
      return { ok: true };
    },
  );

  /**
   * ADR-015 P2：运行中人工插话（steer）。
   *
   * 仅人类可写入：requireAuth 只签发人类会话 token（by 从登录态取，调用方不可伪造）；
   * text 纯文本 ≤2000 字。只对当前在飞阶段生效；取消在飞执行并以 epoch+1 重投，
   * steerMessages 随 StageContext 下发，lifecycle/steer 事件进 trace。
   */
  app.post<{ Params: { stageId: string }; Body: { requestId: string; projectId: string; text: string } }>(
    '/api/v1/stages/:stageId/steer',
    {
      preHandler: app.requireAuth,
      schema: { params: paramsSchema('stageId'), body: steerStageBodySchema },
      config: { rateLimit: { max: writeRateLimitMax } },
    },
    async (request) => {
      assertRequestId({ ...request.body }, `steerStage(${request.params.stageId})`);
      if (typeof deps.flowEngine.steerStage !== 'function') {
        throw Object.assign(new Error('当前引擎不支持运行中 steer（仅 Temporal 引擎支持）'), {
          statusCode: 501,
        });
      }
      const by = request.currentUser?.username ?? 'unknown';
      await deps.flowEngine.steerStage({
        requestId: request.body.requestId,
        projectId: request.body.projectId,
        stageId: request.params.stageId,
        text: request.body.text,
        by,
      });
      return { ok: true, by };
    },
  );

  /** ADR-015 P0：放弃整条 pipeline（不可恢复终态；未开始阶段一并收口）。 */
  app.post<{ Body: AbortPipelineCommand }>(
    '/api/v1/pipeline/abort',
    {
      preHandler: app.requireAuth,
      schema: { body: abortPipelineBodySchema },
      config: { rateLimit: { max: writeRateLimitMax } },
    },
    async (request) => {
      assertRequestId({ ...request.body }, 'abortPipeline');
      await deps.flowEngine.abortPipeline(request.body);
      return { ok: true };
    },
  );

  // =========================================================================
  // 产物（I-27 简版 + MVP 写入测试入口）
  // =========================================================================

  app.post<{ Body: ArtifactPutInput }>(
    '/api/v1/artifacts',
    { preHandler: app.requireAuth, schema: { body: artifactPutBodySchema } },
    async (request) => {
      const stored = await deps.artifactStore.put(request.body);
      artifactRegistry.set(stored.artifactId, stored);
      return stored;
    },
  );

  app.get<{ Params: { artifactId: string } }>(
    '/api/v1/artifacts/:artifactId',
    { schema: { params: paramsSchema('artifactId') } },
    async (request) => {
      const ref = artifactRegistry.get(request.params.artifactId);
      if (ref === undefined) {
        throw new ApiResourceNotFoundError(`产物不存在: ${request.params.artifactId}`);
      }
      return deps.artifactStore.resolve(ref);
    },
  );

  // =========================================================================
  // 产物内容读取（批次4：#3 产物可查看/下载）
  // -------------------------------------------------------------------------
  // pipeline 产物只有引用（artifactId/uri），真实文件在 sidecar 工作区
  // （openhands-workspace / sandbox 按 conversation_id 分子目录）。sidecar 持有
  // 工作区卷，故本端点代理到 sidecar 的 GET /v1/artifacts/content 读取内容，
  // 供前端产物 Tab / 看板弹窗查看与下载（文本或 base64）。
  // =========================================================================
  const sidecarBase = process.env.DLC_SIDECAR_BASE ?? 'http://localhost:8000';

  app.get<{
    Params: { projectId: string };
    Querystring: { stageId?: string; uri?: string; goalRef?: string };
  }>(
    '/api/v1/projects/:projectId/artifacts/content',
    { schema: { params: paramsSchema('projectId') } },
    async (request, reply) => {
      const { projectId } = request.params;
      const stageId = request.query.stageId?.trim();
      const uri = request.query.uri?.trim();
      if (!stageId || !uri) {
        throw Object.assign(new Error('stageId 与 uri 必填（产物相对路径）'), {
          statusCode: 400,
        });
      }
      let res: Response;
      try {
        const qs = new URLSearchParams({ projectId, stageId, uri });
        if (request.query.goalRef) qs.set('goalRef', request.query.goalRef);
        res = await fetch(`${sidecarBase}/v1/artifacts/content?${qs.toString()}`);
      } catch (err) {
        throw Object.assign(
          new Error(`产物服务不可达（${err instanceof Error ? err.message : String(err)}）`),
          { statusCode: 502 },
        );
      }
      if (res.status === 404) {
        throw new ApiResourceNotFoundError(`产物文件不存在: ${uri}`);
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw Object.assign(new Error(`产物服务错误 ${res.status}${body ? `: ${body}` : ''}`), {
          statusCode: 502,
        });
      }
      reply.header('content-type', 'application/json; charset=utf-8');
      return res.json();
    },
  );

  // =========================================================================
  // 组织与需求管理域（认证 / 团队 / 成员 / 需求 / 阶段分配 / 用户）
  // =========================================================================

  registerOrgRoutes(app, {
    org: deps.org,
    flowEngine: deps.flowEngine,
    templateRepository: deps.templateRepository,
    configService: deps.configService,
    sessionSecret: deps.sessionSecret,
  });
  registerDingtalkRoutes(app, { org: deps.org });
  registerDingtalkSyncRoutes(app, { org: deps.org });

  // 身份与权限管理 API（阶段 5：space / membership / policy / grant / change-request）
  if (deps.authorize !== undefined) {
    registerAuthorizeRoutes(app, { org: deps.org, authorize: deps.authorize });
  }

  // =========================================================================
  // G-06 度量看板 v1（只读聚合：summary / bhs / gates / failure-modes）
  // =========================================================================

  registerMetricsRoutes(app, { observability: deps.observability, org: deps.org });
  // ADR-015 P1 可见性：trace 只读查询 + SSE 实时流（旁路只读）。
  registerTraceRoutes(app, { observability: deps.observability });

  // =========================================================================
  // 段 A Agent Profile 配置（目录 CRUD + 默认链 + 解析预览）
  // =========================================================================

  registerAgentProfileRoutes(app, { agentProfileStore: deps.agentProfileStore, org: deps.org });

  // =========================================================================
  // G-20 prompt 模板库（WBS 3.6/5.4：list / by-stage / get / save）
  // =========================================================================

  registerPromptRoutes(app, { promptLibrary: deps.promptLibrary });

  // =========================================================================
  // ADR-014 D3-3 团队可写追加检查项（list / save / remove，保存即注册 team:* hook）
  // =========================================================================

  if (deps.teamChecks !== undefined) {
    registerTeamCheckRoutes(app, { teamChecks: deps.teamChecks });
  }

  // =========================================================================
  // G-01/G-21 知识库 + 知识导入（WBS 3.3/5.1.1：CRUD / search / write-back / import）
  // =========================================================================

  registerKnowledgeRoutes(app, {
    knowledgeLibrary: deps.knowledgeLibrary,
    retrievalProvider: deps.knowledgeRetrieval,
  });

  // =========================================================================
  // 门禁配置单元 + 模板阶段绑定（M0/M2：多模板复用同一套 L1/L2/L3 配置）
  // =========================================================================

  registerGateProfileRoutes(app, {
    gateProfileRepository: deps.gateProfileRepository,
    gateProfileBindingRepository: deps.gateProfileBindingRepository,
  });

  // =========================================================================
  // G-15 高危操作审批单（WBS 7.2/5.6：待批队列 + 异步审批 + 审计）
  // =========================================================================

  registerApprovalRoutes(app, { org: deps.org, auditRepository: deps.auditRepository });

  // =========================================================================
  // 阶段文档（缺口②：产品上传/粘贴文档到阶段，文档驱动 SDLC）
  // =========================================================================

  registerStageDocumentRoutes(app, { org: deps.org });

  // =========================================================================
  // 学习闭环（缺口⑱⑲：按需求评估 + 高优先级提示 + AI 建议→人 review→经验入库）
  // =========================================================================

  registerLearningRoutes(app, {
    qualityArchive: deps.qualityArchive,
    knowledgeLibrary: deps.knowledgeLibrary,
  });

  // =========================================================================
  // 校验历史（缺口⑤：按需求查询校验记录 + diff 比对 + 下载导出）
  // =========================================================================

  registerValidationHistoryRoutes(app, { validationHistory: deps.validationHistory });

  // =========================================================================
  // 观测 / 日志排查（观测诊断 + 最近审计记录）
  // =========================================================================

  app.get('/api/v1/observability/diagnostics', async () => {
    const obs = deps.observability as unknown as { getDiagnostics?: () => unknown };
    const diagnostics =
      typeof obs.getDiagnostics === 'function' ? obs.getDiagnostics() : { totalEvents: -1 };
    const recentAudit = deps.auditRepository ? await deps.auditRepository.list({}) : [];
    return { diagnostics, recentAudit: recentAudit.slice(-100).reverse() };
  });

  // 审计记录分页查询（最近在前；替代 diagnostics 里「最近 100 条倒序」的全量截断）。
  app.get<{ Querystring: { page?: string; pageSize?: string; projectId?: string; stageId?: string } }>(
    '/api/v1/audit',
    async ({ query }) => {
      const page = Math.max(1, Number.parseInt(query.page ?? '1', 10) || 1);
      const pageSize = Math.min(100, Math.max(1, Number.parseInt(query.pageSize ?? '20', 10) || 20));
      const filter = { projectId: query.projectId, stageId: query.stageId };
      if (deps.auditRepository === undefined) {
        return { items: [], total: 0, page, pageSize };
      }
      const [items, total] = await Promise.all([
        deps.auditRepository.list({
          ...filter,
          order: 'desc',
          limit: pageSize,
          offset: (page - 1) * pageSize,
        }),
        deps.auditRepository.count(filter),
      ]);
      return { items, total, page, pageSize };
    },
  );

  // =========================================================================
  // 统一错误映射（AT-6：业务状态不进这里；这里只处理协议/校验/领域冲突）
  // =========================================================================

  app.setErrorHandler((error, _request, reply) => {
    const status = httpStatusForError(error);
    if (status >= 500) {
      reply.log.error({ err: error }, 'api 未处理错误');
    }
    void reply.code(status).send({
      ok: false,
      error: {
        name: error instanceof Error ? error.name : 'Error',
        message: error instanceof Error ? error.message : String(error),
      },
    });
  });

  return app;
}

/** 错误 → HTTP 状态码（协议层映射；与业务状态映射 stageStatusToHttp 正交）。 */
function httpStatusForError(error: unknown): number {
  // 框架级错误（Fastify schema 校验 400 等）保留其自带状态码
  if (typeof error === 'object' && error !== null) {
    const statusCode = (error as { statusCode?: unknown }).statusCode;
    if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 600) {
      return statusCode;
    }
  }
  if (
    error instanceof WorkflowNotFoundError ||
    error instanceof StageNotFoundError ||
    error instanceof ApiResourceNotFoundError ||
    // Temporal 模式的引擎（TemporalFlowEngine）抛 @temporalio/common 的 WorkflowNotFoundError
    // （name 同为 'WorkflowNotFoundError'）—— 按 name 识别为 404，与 orc-flow 版行为一致。
    (error instanceof Error && error.name === 'WorkflowNotFoundError')
  ) {
    return 404;
  }
  if (error instanceof StateGuardError) {
    return 409; // 非法状态转移（决策/重跑前置条件不满足），域冲突
  }
  if (error instanceof TypeError) {
    return 422; // AT-5 requestId 语义非法（FR-01：写命令无合法 requestId → 422）
  }
  return 500;
}
