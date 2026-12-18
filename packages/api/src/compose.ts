/**
 * @dlc/api — 组合根（应用层装配）：把 P1~P5 + P7 各模块的真实实现按依赖倒置接线。
 *
 * 装配图（单向无环，ADR-002/003/004/005）：
 *
 *   assemble()
 *     ├─ ArtifactStoreImpl(new InMemoryStorage())        ← M-ORC-04（叶子，Claim Check）
 *     ├─ ConfigServiceImpl({repository: InMemoryTemplateRepository + DEFAULT_TEMPLATE})
 *     │                                                   ← M-ORC-05（叶子；仓库预置 active 模板，
 *     │                                                      否则 mergeAndLock 无法锁定引用 F-1004）
 *     ├─ ObservabilityImpl({sink: MemoryJsonlSink()})    ← M-XCUT-01（叶子；MVP 内存 sink 不写文件）
 *     ├─ GateChainImpl({artifactStore, observability})   ← M-ORC-02（l3Evaluator 缺省 MockEvaluator）
 *     ├─ HITLOrchestratorImpl({artifactStore, observability}) ← M-ORC-03
 *     ├─ MockToolExecutor / SidecarHttpClient        ← M-TOOL-01（确定性内存执行体；
 *     │     传 sidecarBaseUrl 时换真实边车 HTTP 客户端 P6）
 *     └─ FlowEngineImpl({gateChain, hitlOrchestrator, artifactStore,
 *                        configService, toolExecutor, observability}) ← M-ORC-01（状态机唯一写者 AT-3）
 *
 * 架构红线：
 *  - api 是组合根（eslint DEP_RULES 放开），是唯一可 import 全部 orc-* + observability + contracts
 *    + contracts-internal 的出口；不得 import 其他组合根（worker）。
 *  - 各模块构造器注入接口（依赖倒置），本文件只做物理接线，不改任何模块源码。
 *  - MVP 缺省全部走内存实现（InMemoryStorage / InMemoryTemplateRepository / MemoryJsonlSink /
 *    MockToolExecutor），不写文件、不起网络、不起真实 Temporal/边车 —— 集成阶段逐个换真实实现
 *    （边车：assemble({ sidecarBaseUrl }) 即切换 SidecarHttpClient）。
 *  - Phase 1 去内存化（deployment-architecture.md）：assemble({ databaseUrl }) 时除 org/模板/
 *    产物元数据/审计/读模型外，质量档案（PostgresQualityArchive）/ prompt 模板库（PostgresPromptLibrary）/
 *    知识库（PostgresKnowledgeLibrary）/ 校验历史（PostgresValidationHistory）一并切 Postgres，
 *    api 多副本共享同一 PG（横向扩展前提）；产物内容仍 InMemoryStorage（无 PG 内容存储，TODO 见 assemble）。
 */
import type {
  ArtifactStore,
  ConfigService,
  FlowEngine,
  HookRuntime,
  StageDocumentSource,
  ToolExecutor,
  ToolHealth,
} from '@dlc/contracts-internal';
import type { FlowTemplate, PipelineJson, StageConfig, StageContext, StageResult } from '@dlc/contracts';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  ArtifactStoreImpl,
  InMemoryStorage,
  PostgresArtifactMetadataStore,
  ensureArtifactMetaSchema,
} from '@dlc/orc-artifact';
import {
  buildSeedGateProfiles,
  ConfigServiceImpl,
  InMemoryGateProfileBindingRepository,
  InMemoryGateProfileRepository,
  InMemoryTemplateRepository,
  PostgresGateProfileBindingRepository,
  PostgresGateProfileRepository,
  PostgresTemplateRepository,
  ensureFlowTemplateSchema,
  ensureGateProfileSchema,
  getDefaultStageSchema,
  type GateProfileBindingRepository,
  type GateProfileRepository,
  type TemplateRepository,
} from '@dlc/orc-config';
import {
  createHttpLlmEvaluator,
  evaluatorRegistryFrom,
  GateChainImpl,
  L3_RULES_ARCHITECTURE_V1,
  L3_RULES_ARCHITECTURE_V1_VERSION,
  L3_RULES_REQUIREMENT_V1,
  L3_RULES_REQUIREMENT_V1_VERSION,
  L3_RULES_V1,
  L3_RULES_V1_VERSION,
  RuleBasedL3Evaluator,
  type L3Evaluator,
} from '@dlc/orc-gate';
import { HITLOrchestratorImpl } from '@dlc/orc-human';
import {
  DEFAULT_TEMPLATE,
  FlowEngineImpl,
  InMemoryValidationHistory,
  PostgresAuditRepository,
  PostgresPipelineStateStore,
  PostgresValidationHistory,
  ensureAuditLogSchema,
  ensureProjectSnapshotSchema,
  ensureValidationHistorySchema,
  resolveAgentProfile,
} from '@dlc/orc-flow';
import type { AgentProfileChain, AuditRepository, FlowEngineOptions, ValidationHistory } from '@dlc/orc-flow';
import { InMemoryAgentProfileStore } from './agent-profile-store.js';
import { ObservabilityImpl } from '@dlc/observability';
import { SidecarHttpClient } from '@dlc/tool-client';
import {
  InMemoryQualityArchive,
  PostgresQualityArchive,
  ensureQualitySchema,
  type RequirementLearningArchive,
} from '@dlc/quality-archive';
import {
  createInMemoryOrgRepository,
  DEFAULT_REQUIREMENT_TEMPLATE,
  ensureOrgSchema,
  PostgresOrgRepository,
  type OrgRepository,
  type User,
} from '@dlc/org';
import {
  createInMemoryAuthorizeRepository,
  PostgresAuthorizeRepository,
  type AuthorizeRepository,
} from '@dlc/authorize';
import { bootstrapPolicies } from './authorize-guard.js';
import {
  InMemoryPromptLibrary,
  PostgresPromptLibrary,
  ensurePromptSchema,
  resolvePromptPack,
  seedBaselines,
  type PromptLibrary,
} from '@dlc/prompt-library';
import {
  InMemoryKnowledgeLibrary,
  PostgresKnowledgeLibrary,
  ensureKnowledgeSchema,
  type KnowledgeLibrary,
  type RetrievalProvider,
  createLibraryRetrievalProvider,
} from '@dlc/knowledge-base';
import { InMemoryHookRuntime } from './hook-runtime.js';
import { TeamCheckService } from './team-checks.js';
import { hashPassword } from './password.js';
// #3 Temporal 统一：Temporal 模式（真实 Temporal client 启 workflow）的引擎实现。
// AT-1 边界：api（组合根）允许 import @dlc/worker（见 eslint.config.js DEP_RULES + architecture-check.ts）。
import { createTemporalFlowEngine } from '@dlc/worker';

/**
 * 引擎运行时视图：FlowEngine 写命令 + 只读观测方法（FlowEngineImpl 与 TemporalFlowEngine 均实现）。
 * 只读方法返回类型为「同步值 | Promise」联合 —— 内存引擎同步返回、Temporal 引擎经 Query 异步返回，
 * 路由层 await 后统一消费（Fastify async handler 自动展平）。
 */
export interface EngineRuntime extends FlowEngine {
  getPipeline(projectId: string): PipelineJson | Promise<PipelineJson>;
  isRunning(projectId: string): boolean | Promise<boolean>;
  getStageConfigs(projectId: string): Record<string, StageConfig> | Promise<Record<string, StageConfig>>;
  listRunningWorkflows(): string[] | Promise<string[]>;
}

/** 确定性成功结果（所有阶段缺省输出；真实边车返回前仅作占位）。 */
export const MOCK_SUCCESS_RESULT: StageResult = {
  status: 'SUCCESS',
  artifacts: [],
  metrics: { tokens: 0, durationMs: 0, retries: 0 },
};

/**
 * 确定性内存 ToolExecutor（M-TOOL-01 接缝实现）。
 *
 * - executeStage：按 stageId 查 stageResults（缺省 SUCCESS、无产物）；stageResults 为公开可变字段，
 *   测试可在运行时改值驱动 FAILED/GATE_BLOCKED/NEEDS_REVIEW 分支。
 * - health：返回 {ok:true, modelTemplate:'mock'}（真实边车 health 含 modelTemplate 断言 I-22）。
 *
 * 真实 HTTP 调用边车（POST /v1/stages/run）留集成阶段（P6 SidecarHttpClient）。
 */
export class MockToolExecutor implements ToolExecutor {
  /** stageId → 固定 StageResult（缺省 SUCCESS）。 */
  stageResults: Record<string, StageResult>;

  constructor(stageResults: Record<string, StageResult> = {}) {
    this.stageResults = stageResults;
  }

  async executeStage(ctx: StageContext, _cfg: StageConfig): Promise<StageResult> {
    const override = this.stageResults[ctx.stageId];
    return override ?? MOCK_SUCCESS_RESULT;
  }

  async health(): Promise<ToolHealth> {
    return { ok: true, modelTemplate: 'mock' };
  }
}

/** assemble() 可覆写项（全部可选；缺省走 MVP 内存装配）。 */
export interface AssembleOptions {
  /** workflowId 命名空间前缀（默认 'dlc'，FlowEngineOptions.namespace）。 */
  namespace?: string;
  /** 时钟（默认 ISO now，FlowEngineOptions.now）。 */
  now?: () => string;
  /** 工具执行体（默认 MockToolExecutor，全部 SUCCESS；显式注入优先于 sidecarBaseUrl）。 */
  toolExecutor?: ToolExecutor;
  /** 边车 baseUrl：传入时用 SidecarHttpClient 替代 MockToolExecutor（真实 HTTP 执行体，P6 I3-1）。 */
  sidecarBaseUrl?: string;
  /** Postgres 连接串：传入时各数据域接真实 Postgres（数据外置，Phase 1 去内存化）——
   *  配置/产物元数据/读模型/审计 + 质量档案/prompt 模板库/知识库/校验历史；不传（测试/内存模式）回退 InMemory。 */
  databaseUrl?: string;
  /**
   * 知识库实现显式注入（可选，优先于 databaseUrl 推导）：传入即作为 knowledgeLibrary 装配，
   * 用于 http 等外部实现（HttpKnowledgeLibrary 远端知识库，见 @dlc/knowledge-base）；缺省不传
   * 时按 pool（databaseUrl）存在与否自动走 PostgresKnowledgeLibrary / InMemoryKnowledgeLibrary。
   */
  knowledgeLibrary?: KnowledgeLibrary;
  /**
   * 知识库读平面显式注入（ADR-013 D1/D3）：如 `HttpRetrievalProvider` 接外部中间件。
   * 缺省时把 `knowledgeLibrary` 适配成读平面 provider（本地语义检索）。
   */
  retrievalProvider?: RetrievalProvider;
  /**
   * 项目 → 流程模板解析（FlowEngineOptions.resolveTemplate）。
   * 缺省：按 projectId 查 org 需求（Requirement.templateRefId/templateRefVersion）→ 查流程模板
   * 仓库（@dlc/orc-config TemplateRepository）返回对应 FlowTemplate；需求不存在 / 未选模板 /
   * 仓库查不到 → 回退内置 DEFAULT_TEMPLATE（缺口①接线）。显式传入时完全覆写。
   */
  resolveTemplate?: (projectId: string) => Promise<FlowTemplate>;
  /** 门控调度（阶段 2）：true 时 manual 阶段等上传文档 + transitionStage 手动流转；默认 false（全自动）。 */
  gateManualStages?: boolean;
  /**
   * Temporal 模式（#3 Temporal 统一）：传入后 flowEngine 用 @dlc/worker 的 TemporalFlowEngine
   * （真实 Temporal client 启 workflow：断点续跑 = durable execution，防双跑 = REJECT_DUPLICATE）；
   * 缺省 undefined = FlowEngineImpl（orc-flow 内存引擎，测试/开发，现有用例零改动）。
   * 生产入口 server.ts 默认注入本参数（DLC_TEMPORAL_ADDRESS 缺省 localhost:7233、taskQueue 缺省
   * dlc-task-queue；DLC_TEMPORAL_ADDRESS 显式设空串才回退内存模式）；本参数仅测试/单机开发不传。
   * 装配时要求 worker 侧已起对应 Temporal worker（同 taskQueue）消费 workflow 任务。
   */
  temporal?: {
    /** Temporal frontend gRPC 地址（如 127.0.0.1:7233；Connection.lazy 首次 RPC 才连接）。 */
    address: string;
    /** workflow 所在 taskQueue（与 worker 注册的 taskQueue 必须一致）。 */
    taskQueue: string;
    /** namespace（缺省 'default'，与 @dlc/worker server.ts 一致）。 */
    namespace?: string;
  };
  /** 会话签名密钥（HMAC-SHA256，session.ts signSessionToken/verifySessionToken）。
   *  生产由 server.ts 读 DLC_SESSION_SECRET 注入；测试可注入固定值保证 token 确定性。 */
  sessionSecret?: string;
}

/** assemble() 返回的装配结果（供路由注入 / 测试断言）。 */
export interface ComposedRuntime {
  /** 引擎实例（EngineRuntime：FlowEngine 写命令 + 只读观测；Temporal 模式 = TemporalFlowEngine）。 */
  flowEngine: EngineRuntime;
  artifactStore: ArtifactStore;
  configService: ConfigService;
  observability: ObservabilityImpl;
  toolExecutor: ToolExecutor;
  /** 组织与需求管理域仓储（用户/团队/成员/需求/阶段分配）。 */
  org: OrgRepository;
  /** 权限服务仓储（阶段 5：策略/授权/审计）。 */
  authorize: AuthorizeRepository;
  /**
   * 流程模板仓储（M-ORC-05，FlowTemplate：get/list/save）—— 默认 resolveTemplate 的数据源；
   * 测试/集成阶段可注册非默认模板（缺省仅预置 DEFAULT_TEMPLATE）。
   */
  templateRepository: TemplateRepository;
  /** 门禁配置单元仓储（GateProfile：多模板复用同一套 L1/L2/L3 配置） */
  gateProfileRepository: GateProfileRepository;
  /** 模板阶段 → 门禁配置单元绑定仓储（按 template id@version + stageId 锁定） */
  gateProfileBindingRepository: GateProfileBindingRepository;
  /** 审计仓储（Postgres 时暴露给 api 查询日志；测试无 pool 时 undefined）。 */
  auditRepository?: AuditRepository;
  /** 产物质量档案（M-QA-01：BHS+成败记录 + 双周汇总；供后续路由查询）。 */
  qualityArchive: RequirementLearningArchive;
  /** prompt 模板库（G-08 / WBS 3.6：promptRef → 模板 CRUD；G-20 模板库 UI 数据源）。 */
  promptLibrary: PromptLibrary;
  /** 知识库（G-01 / WBS 3.3：条目 CRUD + 检索 + AI 写回 + 导入；G-21 知识导入数据源）。 */
  knowledgeLibrary: KnowledgeLibrary;
  /**
   * 知识库读平面（ADR-013 D1/D3）：外部中间件只需实现 `RetrievalProvider`。
   * 默认把 `knowledgeLibrary` 适配成读平面 provider；接外部实现时用 `options.retrievalProvider`
   * 注入（如 `HttpRetrievalProvider`）或 `options.retrievalRoutes` 走 `CapabilityAwareRouter`。
   */
  knowledgeRetrieval: RetrievalProvider;
  /** 校验历史（缺口⑤：每次校验留痕，按需求查询/diff/导出）。 */
  validationHistory: ValidationHistory;
  /**
   * 阶段 hook 执行器（M-HOOK-01，B3）：内存 HookRuntime（预置 gate:l1/l2/l3 + lint +
   * coverage + pre:upstream），已注入 flowEngineOptions.hookRuntime —— StageConfig 声明了
   * prevHooks/postHooks 的阶段在 transitionStage/runStage 前后真正执行门禁校验。
   */
  hookRuntime: HookRuntime;
  /** 团队可写追加检查项注册表（ADR-014 D3-3；保存即把 team:* hook 注册进 hookRuntime）。 */
  teamChecks: TeamCheckService;
  /** 会话签名密钥（注册 auth 用；server.ts 读 env 注入，测试可注入固定值）。 */
  sessionSecret: string;
  /** Agent Profile 配置存储（目录 + 默认链；内存 MVP，UI/API 读写）。 */
  agentProfileStore: InMemoryAgentProfileStore;
}

/**
 * A2 用户数据源 bootstrap 种子用户（本地/MVP 首次启动开箱即用）。
 *
 * 生产环境的用户应由钉钉通讯录同步填充（POST /api/v1/auth/dingtalk/sync，配
 * DINGTALK_APP_KEY/DINGTALK_APP_SECRET 后调用即可同步，见 dingtalk-sync.ts）；
 * 本种子仅在 users.list 为空时注入，避免覆盖任何已同步/已注册的用户。
 * 注意：演示用户名避开测试用名（zhangsan/lisi/wangwu），防止与注册用例冲突。
 */
const SEED_USERS: ReadonlyArray<{ username: string; password: string; name: string; isGlobalAdmin?: boolean }> = [
  { username: 'admin', password: 'admin123', name: '系统管理员', isGlobalAdmin: true },
  { username: 'demo.pm', password: 'demo123', name: '产品负责人' },
  { username: 'demo.arch', password: 'demo123', name: '架构师' },
  { username: 'demo.dev', password: 'demo123', name: '开发工程师' },
  { username: 'demo.qa', password: 'demo123', name: '测试工程师' },
];

/** 空库时注入种子用户（幂等：已有任何用户即跳过）。 */
async function seedDefaultUsers(org: OrgRepository): Promise<void> {
  if ((await org.users.list()).length > 0) return;
  const now = new Date().toISOString();
  for (const seed of SEED_USERS) {
    const user: User = {
      id: randomUUID(),
      username: seed.username,
      passwordHash: hashPassword(seed.password),
      name: seed.name,
      authSource: 'local',
      status: 'active',
      ...(seed.isGlobalAdmin === true ? { isGlobalAdmin: true } : {}),
      createdAt: now,
      updatedAt: now,
    };
    await org.users.save(user);
  }
}

/**
 * 组合根装配入口。返回 { flowEngine, artifactStore, configService, observability, toolExecutor }。
 *
 * 注意：InMemoryTemplateRepository 预置 DEFAULT_TEMPLATE（active）—— FlowEngineImpl.start 会先
 * validate 再 mergeAndLock 锁定 templateRef，空仓库会导致 TEMPLATE_NOT_FOUND（F-1004）。
 */
export async function assemble(options: AssembleOptions = {}): Promise<ComposedRuntime> {
  // ---- Postgres 接线（数据外置）：传入 databaseUrl 时各数据域接真实 Postgres ----
  let pool: Pool | undefined;
  if (options.databaseUrl) {
    pool = new Pool({ connectionString: options.databaseUrl });
    await ensureFlowTemplateSchema(pool);
    await ensureArtifactMetaSchema(pool);
    await ensureProjectSnapshotSchema(pool);
    await ensureAuditLogSchema(pool);
    await ensureOrgSchema(pool);
    // Phase 1 去内存化：质量档案 / prompt 模板库 / 知识库 / 校验历史 四域切 Postgres
    await ensureQualitySchema(pool);
    await ensurePromptSchema(pool);
    await ensureKnowledgeSchema(pool);
    await ensureValidationHistorySchema(pool);
    await ensureGateProfileSchema(pool);
  }

  // ---- 组织与需求管理域（用户/团队/成员/需求/阶段分配）----
  const org: OrgRepository = pool ? new PostgresOrgRepository(pool) : createInMemoryOrgRepository();
  await org.templates.save(DEFAULT_REQUIREMENT_TEMPLATE); // bootstrap：默认流程模板入仓（UPSERT 幂等）

  // 权限服务（阶段 5）：策略/授权/审计仓储，物理复用同一 Postgres
  const authorize = pool
    ? new PostgresAuthorizeRepository(pool)
    : createInMemoryAuthorizeRepository();
  // 种子策略（幂等 UPSERT，固定 id）：enforce 模式的前置条件，让新引擎能复现现有权限语义
  for (const p of bootstrapPolicies()) await authorize.policies.save(p);
  // A2 用户数据源：空库预置默认管理员 + 演示用户（生产应由钉钉同步填充，见 seedDefaultUsers 注释）。
  await seedDefaultUsers(org);

  // ---- 叶子：M-ORC-04 / M-ORC-05 / M-XCUT-01 ----
  // 产物内容存储（Claim Check 内容面）：Phase 1 去内存化 —— 元数据已落 PG
  // （PostgresArtifactMetadataStore），**内容仍 InMemoryStorage**：@dlc/orc-artifact 现无
  // Postgres 内容存储实现（只有 InMemoryStorage / FileSystemStorage，StorageBackend 接口已留，
  // storage.ts:51），产物内容 PG/S3/MinIO 留后续（deployment-architecture.md C4/C5，PD-S1）。
  // TODO(产物内容 PG)：接 PostgresStorageBackend / 对象存储后替换 new InMemoryStorage()。
  const artifactStore = pool
    ? new ArtifactStoreImpl(new InMemoryStorage(), new PostgresArtifactMetadataStore(pool))
    : new ArtifactStoreImpl(new InMemoryStorage());
  const repository = pool ? new PostgresTemplateRepository(pool) : new InMemoryTemplateRepository();
  await repository.save(DEFAULT_TEMPLATE); // bootstrap：active 模板入仓（Postgres UPSERT / 内存均幂等）
  // 门禁配置单元 + 模板阶段绑定（M0）：支持"多个模板的同一阶段复用同一套 L1/L2/L3 配置"。
  const gateProfileRepository: GateProfileRepository = pool
    ? new PostgresGateProfileRepository(pool)
    : new InMemoryGateProfileRepository();
  const gateProfileBindingRepository: GateProfileBindingRepository = pool
    ? new PostgresGateProfileBindingRepository(pool)
    : new InMemoryGateProfileBindingRepository();
  for (const seed of buildSeedGateProfiles()) {
    await gateProfileRepository.save(seed); // bootstrap：预置人机三阶段基础档（UPSERT 幂等）
  }
  const configService = new ConfigServiceImpl({
    repository,
    profileRepository: gateProfileRepository,
    bindingRepository: gateProfileBindingRepository,
  });
  // 观测：默认 FileJsonlSink（落盘 events/，可 DLC_OBS_EVENTS_DIR 覆盖）；
  // exporter 默认 Mock，设 DLC_OTLP_ENDPOINT 时自动切 HttpOtlpExporter（Langfuse OTLP 上报）。
  const observability = new ObservabilityImpl({});
  // 审计仓储（Postgres 时暴露给 api 查询；测试无 pool 时为 undefined，走 InMemory）
  const auditRepository: AuditRepository | undefined = pool
    ? new PostgresAuditRepository(pool)
    : undefined;
  // 质量档案（M-QA-01，WBS 4.4）：pool 存在时接 PostgresQualityArchive（真实持久化，
  // 重启不丢、多实例共享，ensureQualitySchema + 001-quality-archive.sql）；无 pool
  // （测试/内存模式）仍 InMemoryQualityArchive（向后兼容）。
  const qualityArchive = pool ? new PostgresQualityArchive(pool) : new InMemoryQualityArchive();
  // prompt 模板库（G-08，WBS 3.6）：pool 存在时接 PostgresPromptLibrary（同接口，签名零改动）。
  const promptLibrary: PromptLibrary = pool
    ? new PostgresPromptLibrary(pool)
    : new InMemoryPromptLibrary();
  // ADR-014 D3-2：幂等补齐平台提示词基线（已存在不覆盖）；团队 fork 后改写为 team 模板。
  await seedBaselines(promptLibrary);
  // 知识库（G-01，WBS 3.3）：显式注入（HttpKnowledgeLibrary 等外部实现）优先；
  // 缺省 pool 存在时接 PostgresKnowledgeLibrary（关键词 ILIKE + 本地语义近似）。
  const knowledgeLibrary: KnowledgeLibrary =
    options.knowledgeLibrary ??
    (pool ? new PostgresKnowledgeLibrary(pool) : new InMemoryKnowledgeLibrary());

  // ADR-013：读平面默认由既有库适配（能力声明 = 本地基线）；外部 provider 显式注入优先。
  const knowledgeRetrieval: RetrievalProvider =
    options.retrievalProvider ??
    createLibraryRetrievalProvider(knowledgeLibrary, { name: 'knowledge-library' });

  // ---- 依赖注入接线（单向无环）----
  // L3 评估器注册表：evaluatorRef → 评估器（真实 LLM / 确定性规则集）。配了 evaluatorRef 就必须可解析，
  // 解析不到按只严不松报错（无 Mock 兜底）；真实 LLM 评估器缺 token/网络失败时其内部走旁路降级不阻断。
  const l3Evaluators = new Map<string, L3Evaluator>();
  l3Evaluators.set('evaluator/dev-l3', createHttpLlmEvaluator()); // 真实 LLM（develop 默认 L3）
  l3Evaluators.set(`ruleset/l3-rules@${L3_RULES_V1_VERSION}`, new RuleBasedL3Evaluator(L3_RULES_V1));
  l3Evaluators.set(
    `ruleset/l3-rules@${L3_RULES_REQUIREMENT_V1_VERSION}`,
    new RuleBasedL3Evaluator(L3_RULES_REQUIREMENT_V1),
  );
  l3Evaluators.set(
    `ruleset/l3-rules@${L3_RULES_ARCHITECTURE_V1_VERSION}`,
    new RuleBasedL3Evaluator(L3_RULES_ARCHITECTURE_V1),
  );
  const gateChain = new GateChainImpl({
    artifactStore,
    observability,
    resolveEvaluator: evaluatorRegistryFrom(l3Evaluators),
  });
  const hitlOrchestrator = new HITLOrchestratorImpl({ artifactStore, observability });
  const toolExecutor =
    options.toolExecutor ??
    (options.sidecarBaseUrl ? new SidecarHttpClient(options.sidecarBaseUrl) : new MockToolExecutor());

  // ---- 缺口①：项目 → 流程模板解析（新建需求选的模板真正驱动流程引擎）----
  // 闭包访问 assemble 内已构造的 org（查 Requirement）与 repository（查 FlowTemplate）：
  //   按 projectId 查 org 需求 → 取 templateRefId/templateRefVersion → 查流程模板仓库返回
  //   对应 FlowTemplate；需求不存在 / 未选模板 / 仓库查不到 → 回退内置 DEFAULT_TEMPLATE。
  // （org-routes 建需求时已把 org 模板 code 统一映射为 flow 的 FlowTemplate id：dlc/{code}。）
  const defaultResolveTemplate = async (projectId: string): Promise<FlowTemplate> => {
    const req = await org.requirements.getByProjectId(projectId);
    if (req !== undefined && req.templateRefId !== '' && req.templateRefVersion !== '') {
      const found = await repository.get(req.templateRefId, req.templateRefVersion);
      if (found !== undefined) return found;
    }
    return DEFAULT_TEMPLATE;
  };

  // ---- M-DOC-01：阶段文档源（org 的 stageDocuments 仓储 → contracts-internal StageDocumentSource）----
  // orc-flow 用它在 buildStageContext 里读上游阶段人上传的文档正文，喂给 AI / 校验。
  const stageDocumentSource: StageDocumentSource = {
    listByStage: async (requirementId, stageId) => {
      const docs = await org.stageDocuments.listByStage(requirementId, stageId);
      return docs.map((d) => ({ stageId: d.stageId, title: d.title, content: d.content }));
    },
  };

  // ---- C1：阶段 schema 源（给 AI 的结构化定义，默认一套 + 负责人可覆盖）----
  // MVP 用 orc-config 内置默认定义（7 个核心阶段各一套）；未内置默认定义的阶段
  // （test-prep/test-case）→ undefined，引擎旁路不阻断。
  // TODO(C1 覆盖)：「负责人可覆盖」的数据源 —— 未来从模板快照（随模板版本锁定的
  //   StageSchemaDefinition）或 org 侧读负责人自定义定义，覆盖时优先于默认定义返回；
  //   当前统一回落 orc-config 的 getDefaultStageSchema。
  const stageSchemaSource = async (stageId: string) => getDefaultStageSchema(stageId);

  // ---- C2：阶段负责人源（arch 负责人 username → archSchema.author → commit 作者）----
  const stageOwnerSource = async (stageId: string, projectId: string): Promise<string | undefined> => {
    try {
      const assignments = await org.stageAssignments.listByRequirement(projectId);
      const assignment = assignments.find((a) => a.stageId === stageId);
      const ownerId = assignment?.ownerIds?.[0];
      if (ownerId === undefined) return undefined;
      const user = await org.users.get(ownerId);
      return user?.username ?? user?.name;
    } catch {
      return undefined;
    }
  };

  // ---- 段 A：Agent Profile 源（profile 目录 + 默认链）----
  // 需求团队经 org.requirements.getByProjectId(projectId).teamId 反查；store 提供
  // 需求×阶段/团队默认/全局默认三层的 chain 输入，orc-flow resolveAgentProfile 单值链求值。
  const agentProfileStore = new InMemoryAgentProfileStore();
  const agentProfileSource = async (
    projectId: string,
    stageId: string,
  ): Promise<AgentProfileChain | null> => {
    try {
      const req = await org.requirements.getByProjectId(projectId);
      return agentProfileStore.getChain(projectId, stageId, req?.teamId);
    } catch {
      return null;
    }
  };

  // 校验历史（缺口⑤）：每次校验留痕，按需求查询/diff/导出。
  // pool 存在时接 PostgresValidationHistory（validation_record 表，多实例共享）；
  // 无 pool（测试/内存模式）仍 InMemoryValidationHistory（向后兼容）。
  const validationHistory = pool
    ? new PostgresValidationHistory(pool)
    : new InMemoryValidationHistory();

  // ---- B3 hook 注入（M-HOOK-01）：内存 HookRuntime ----
  // 预置 gate:l1/l2/l3 + lint:no-console + coverage:floor-80 + pre:upstream-artifacts；
  // 注入 flowEngineOptions.hookRuntime 后，StageConfig 声明了 prevHooks/postHooks 的阶段
  // 在 transitionStage/runStage 前后真正执行门禁校验（任一违规 → GATE_BLOCKED）。
  // 缺省模板（DEFAULT_TEMPLATE）未声明 hooks → 零行为变化，现有用例不受影响。
  const hookRuntime = new InMemoryHookRuntime();
  const teamChecks = new TeamCheckService(hookRuntime);

  const flowEngineOptions: FlowEngineOptions = {
    gateChain,
    hitlOrchestrator,
    artifactStore,
    configService,
    toolExecutor,
    observability,
    hookRuntime,
    ...(pool
      ? {
          pipelineStateStore: new PostgresPipelineStateStore(pool),
          auditRepository,
        }
      : {}),
    qualityArchive,
    stageDocumentSource,
    // ADR-014 D3-1：promptRef → prompt-library（assertTeamUsable + 四段 promptPack）
    resolvePromptPack: (promptRef, stageId) => resolvePromptPack(promptLibrary, promptRef, stageId),
    stageSchemaSource,
    stageOwnerSource,
    agentProfileSource,
    agentProfileCatalog: agentProfileStore.catalogRecord(),
    validationHistory,
    gateManualStages: options.gateManualStages ?? false, // 阶段 2 门控调度（生产 server.ts 显式 true）
    ...(options.namespace !== undefined ? { namespace: options.namespace } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    resolveTemplate: options.resolveTemplate ?? defaultResolveTemplate,
  };

  // 会话签名密钥：生产由 server.ts 读 DLC_SESSION_SECRET 注入（缺省抛错退出），
  // 测试/内存模式缺省用开发占位密钥保证登录/注册能签发 token。
  const sessionSecret = options.sessionSecret ?? 'dev-secret-change-me';

  // #3 Temporal 统一：Temporal 模式（真实 Temporal client 启 workflow，断点续跑/生产部署）
  // 与内存模式（FlowEngineImpl，测试/开发）二选一；不传 temporal → 回退 FlowEngineImpl（向后兼容）。
  let flowEngine: EngineRuntime;
  if (options.temporal !== undefined) {
    flowEngine = createTemporalFlowEngine({
      address: options.temporal.address,
      taskQueue: options.temporal.taskQueue,
      namespace: options.temporal.namespace,
      resolveTemplate: options.resolveTemplate ?? defaultResolveTemplate,
      gateManualStages: options.gateManualStages ?? false,
      agentProfileResolver: async (projectId, stageId) => {
        const chain = await agentProfileSource(projectId, stageId);
        return resolveAgentProfile(chain, agentProfileStore.catalogRecord());
      },
    });
  } else {
    flowEngine = new FlowEngineImpl(flowEngineOptions);
  }

  return {
    flowEngine,
    artifactStore,
    configService,
    observability,
    toolExecutor,
    org,
    authorize,
    agentProfileStore,
    templateRepository: repository,
    gateProfileRepository,
    gateProfileBindingRepository,
    auditRepository,
    qualityArchive,
    promptLibrary,
    knowledgeLibrary,
    knowledgeRetrieval,
    validationHistory,
    hookRuntime,
    teamChecks,
    sessionSecret,
  };
}
