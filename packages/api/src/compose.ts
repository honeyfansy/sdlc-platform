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
 */
import type {
  ArtifactStore,
  ConfigService,
  QualityArchive,
  ToolExecutor,
  ToolHealth,
} from '@dlc/contracts-internal';
import type { FlowTemplate, StageConfig, StageContext, StageResult } from '@dlc/contracts';
import { Pool } from 'pg';
import {
  ArtifactStoreImpl,
  InMemoryStorage,
  PostgresArtifactMetadataStore,
  ensureArtifactMetaSchema,
} from '@dlc/orc-artifact';
import {
  ConfigServiceImpl,
  InMemoryTemplateRepository,
  PostgresTemplateRepository,
  ensureFlowTemplateSchema,
} from '@dlc/orc-config';
import { GateChainImpl } from '@dlc/orc-gate';
import { HITLOrchestratorImpl } from '@dlc/orc-human';
import {
  DEFAULT_TEMPLATE,
  FlowEngineImpl,
  PostgresAuditRepository,
  PostgresPipelineStateStore,
  ensureAuditLogSchema,
  ensureProjectSnapshotSchema,
} from '@dlc/orc-flow';
import type { AuditRepository, FlowEngineOptions } from '@dlc/orc-flow';
import { ObservabilityImpl } from '@dlc/observability';
import { SidecarHttpClient } from '@dlc/tool-client';
import { InMemoryQualityArchive } from '@dlc/quality-archive';
import {
  createInMemoryOrgRepository,
  DEFAULT_REQUIREMENT_TEMPLATE,
  ensureOrgSchema,
  PostgresOrgRepository,
  type OrgRepository,
} from '@dlc/org';
import { InMemoryPromptLibrary, type PromptLibrary } from '@dlc/prompt-library';
import { InMemoryKnowledgeLibrary, type KnowledgeLibrary } from '@dlc/knowledge-base';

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
  /** Postgres 连接串：传入时四个数据域（配置/产物元数据/读模型/审计）接真实 Postgres（数据外置）。 */
  databaseUrl?: string;
  /** 项目 → 流程模板解析（默认 DEFAULT_TEMPLATE，FlowEngineOptions.resolveTemplate）。 */
  resolveTemplate?: (projectId: string) => Promise<FlowTemplate>;
}

/** assemble() 返回的装配结果（供路由注入 / 测试断言）。 */
export interface ComposedRuntime {
  /** 引擎实例（具体类，可调 getPipeline/isRunning/listRunningWorkflows）。 */
  flowEngine: FlowEngineImpl;
  artifactStore: ArtifactStore;
  configService: ConfigService;
  observability: ObservabilityImpl;
  toolExecutor: ToolExecutor;
  /** 组织与需求管理域仓储（用户/团队/成员/需求/阶段分配）。 */
  org: OrgRepository;
  /** 审计仓储（Postgres 时暴露给 api 查询日志；测试无 pool 时 undefined）。 */
  auditRepository?: AuditRepository;
  /** 产物质量档案（M-QA-01：BHS+成败记录 + 双周汇总；供后续路由查询）。 */
  qualityArchive: QualityArchive;
  /** prompt 模板库（G-08 / WBS 3.6：promptRef → 模板 CRUD；G-20 模板库 UI 数据源）。 */
  promptLibrary: PromptLibrary;
  /** 知识库（G-01 / WBS 3.3：条目 CRUD + 检索 + AI 写回 + 导入；G-21 知识导入数据源）。 */
  knowledgeLibrary: KnowledgeLibrary;
}

/**
 * 组合根装配入口。返回 { flowEngine, artifactStore, configService, observability, toolExecutor }。
 *
 * 注意：InMemoryTemplateRepository 预置 DEFAULT_TEMPLATE（active）—— FlowEngineImpl.start 会先
 * validate 再 mergeAndLock 锁定 templateRef，空仓库会导致 TEMPLATE_NOT_FOUND（F-1004）。
 */
export async function assemble(options: AssembleOptions = {}): Promise<ComposedRuntime> {
  // ---- Postgres 接线（数据外置）：传入 databaseUrl 时四个数据域接真实 Postgres ----
  let pool: Pool | undefined;
  if (options.databaseUrl) {
    pool = new Pool({ connectionString: options.databaseUrl });
    await ensureFlowTemplateSchema(pool);
    await ensureArtifactMetaSchema(pool);
    await ensureProjectSnapshotSchema(pool);
    await ensureAuditLogSchema(pool);
    await ensureOrgSchema(pool);
  }

  // ---- 组织与需求管理域（用户/团队/成员/需求/阶段分配）----
  const org: OrgRepository = pool ? new PostgresOrgRepository(pool) : createInMemoryOrgRepository();
  await org.templates.save(DEFAULT_REQUIREMENT_TEMPLATE); // bootstrap：默认流程模板入仓（UPSERT 幂等）

  // ---- 叶子：M-ORC-04 / M-ORC-05 / M-XCUT-01 ----
  const artifactStore = pool
    ? new ArtifactStoreImpl(new InMemoryStorage(), new PostgresArtifactMetadataStore(pool))
    : new ArtifactStoreImpl(new InMemoryStorage());
  const repository = pool ? new PostgresTemplateRepository(pool) : new InMemoryTemplateRepository();
  await repository.save(DEFAULT_TEMPLATE); // bootstrap：active 模板入仓（Postgres UPSERT / 内存均幂等）
  const configService = new ConfigServiceImpl({ repository });
  // 观测：默认 FileJsonlSink（落盘 events/，可 DLC_OBS_EVENTS_DIR 覆盖）；
  // exporter 默认 Mock，设 DLC_OTLP_ENDPOINT 时自动切 HttpOtlpExporter（Langfuse OTLP 上报）。
  const observability = new ObservabilityImpl({});
  // 审计仓储（Postgres 时暴露给 api 查询；测试无 pool 时为 undefined，走 InMemory）
  const auditRepository: AuditRepository | undefined = pool
    ? new PostgresAuditRepository(pool)
    : undefined;
  // 质量档案（M-QA-01，WBS 4.4）：MVP 内存实现（重启不持久）；Postgres 时留 TODO 接
  // PostgresQualityArchive（ensureQualitySchema + 001-quality-archive.sql，见 @dlc/quality-archive）。
  const qualityArchive = new InMemoryQualityArchive();
  // prompt 模板库（G-08，WBS 3.6）：MVP InMemory（重启不持久）；集成阶段换 Postgres 实现。
  const promptLibrary: PromptLibrary = new InMemoryPromptLibrary();
  // 知识库（G-01，WBS 3.3）：MVP InMemory（关键词检索）；集成阶段换 Postgres + embedding 语义检索。
  const knowledgeLibrary: KnowledgeLibrary = new InMemoryKnowledgeLibrary();

  // ---- 依赖注入接线（单向无环）----
  const gateChain = new GateChainImpl({ artifactStore, observability }); // l3Evaluator 缺省 MockEvaluator
  const hitlOrchestrator = new HITLOrchestratorImpl({ artifactStore, observability });
  const toolExecutor =
    options.toolExecutor ??
    (options.sidecarBaseUrl ? new SidecarHttpClient(options.sidecarBaseUrl) : new MockToolExecutor());

  const flowEngineOptions: FlowEngineOptions = {
    gateChain,
    hitlOrchestrator,
    artifactStore,
    configService,
    toolExecutor,
    observability,
    ...(pool
      ? {
          pipelineStateStore: new PostgresPipelineStateStore(pool),
          auditRepository,
        }
      : {}),
    qualityArchive,
    ...(options.namespace !== undefined ? { namespace: options.namespace } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.resolveTemplate !== undefined ? { resolveTemplate: options.resolveTemplate } : {}),
  };
  const flowEngine = new FlowEngineImpl(flowEngineOptions);

  return {
    flowEngine,
    artifactStore,
    configService,
    observability,
    toolExecutor,
    org,
    auditRepository,
    qualityArchive,
    promptLibrary,
    knowledgeLibrary,
  };
}
