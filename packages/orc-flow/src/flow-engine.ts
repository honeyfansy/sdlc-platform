/**
 * FlowEngineImpl —— M-ORC-01 流程引擎核心（`class FlowEngineImpl implements FlowEngine`）。
 *
 * 职责（接口清单 I-06~I-09）：
 *  - start         启动/实例化流程工作流；workflowId = `{namespace}:{projectId}`；
 *                  二次 start 返回 alreadyRunning=true（模拟 Temporal REJECT_DUPLICATE 防双跑）；
 *  - retryStage    门禁打回 / 失败后的显式重执行（retry-stage 信号，attempts+1）；
 *  - submitDecision 人工决策（approve / reject / request-changes，经 StageStateMachine 走状态机）；
 *  - applyPause    观测侧唯一反向控制（pause / resume），经状态守卫。
 *
 * 架构约束：
 *  - AT-1 依赖边界：只 import @dlc/contracts + @dlc/contracts-internal；其余 6 个服务
 *    全部**构造器注入**（组合根在集成阶段接线）。
 *  - AT-3 状态机唯一写者：所有 status 变更一律经 StageStateMachine。
 *  - AT-5 写命令幂等：requestId 去重（processedRequests）。
 *  - 真实 Temporal 不接（留给集成阶段）：用内存 workflow 注册表模拟 workflow/activity 语义。
 *
 * 缺口⑥（下游按需附带上游产物，产物类型粒度）：StageConfigOverride 无
 * 「需要的上游产物类型」字段且契约冻结中（零 schema 变更），MVP 用注入的纯函数
 * FlowEngineOptions.resolveStageInputFilter(stageId) => string[] | undefined 按
 * 产物 type 白名单筛选 stageInputs（见 buildStageContext）；缺省 undefined =
 * 全量附带（向后兼容）。模板级声明字段（StageConfigOverride 加 requiredUpstreamTypes）
 * 留契约解冻后。
 *
 * 小循环自动回流（#2）：code-review 产出 CodeReviewResult.verdict=reject（映射为 GATE_BLOCKED/FAILED）、
 * test 产出 TestResultReport.failed>0（映射为 FAILED/GATE_BLOCKED）且失败可重试
 * （failure.retryable=true）时，若 FlowEngineOptions.autoRework=true（默认 false，向后兼容）
 * 则**免人工自动打回 develop 重跑**：applyResult 的 GATE_BLOCKED / FAILED retryable 分支检测到
 * 节点配置了 rejectToStepKey → 自动 rollbackTo(rejectToStepKey) 重跑（audit action='rollback'），
 * 受 maxRollbacks 防死循环（超限挂起人工，不再自动回退）。autoRework=false 时保持人工
 * submitDecision reject/request-changes 打回（小循环失败是判断策略：由执行体把
 * verdict=reject / failed>0 重写为 retryable 失败，引擎据此自动回流）。
 *
 * E1（CR 单独打回上限）：CR 阶段（stageId 含 'code-review' 或 libraryRef='code-review'）因 verdict=reject 打回
 * （自动回流路径 + 人工 submitDecision reject 裁决路径）**单独计数**（crRejectCounts，
 * 独立于 rollbackCounts「回退开发次数」），超 FlowEngineOptions.maxCrRejects（默认 3）
 * → 挂起人工不再自动回流 / 打回开发，防「评审永远不过」死循环。
 *
 * E2（打回次数按模板可配置）：maxRollbacks / maxCrRejects 可按阶段（模板）配置 ——
 * MVP 用注入的纯函数 FlowEngineOptions.resolveReworkLimits(stageId) => {maxRollbacks,
 * maxCrRejects}（缺省 undefined = 走全局默认，向后兼容）；rollbackTo（按目标阶段）与
 * CR 打回检查（按 CR 阶段）均经 reworkLimitsFor() 解析。模板侧数据源见 orc-config
 * stage-library.ts（code-review/develop 节点 reworkLimits）+ createReworkLimitsResolver 工厂。
 *
 * B2（前置校验）：transitionStage 手动流转 manual 阶段补「前置校验」——若注入 hookRuntime
 * 且当前阶段配置了 prevHooks，流转前先跑 prev hook 自检（查上游文档，collectUpstreamDocuments），
 * 不通过则 blocked **不流转**。语义：「进入阶段一次性前置校验 + 每次流转后置校验」
 * （prev hooks 校验上游文档就绪 = 进入门槛；post hooks 校验本阶段上传文档 = 放行门槛）。
 */
import type {
  AbortPipelineCommand,
  ArtifactQualityEntry,
  ArtifactStore,
  CancelActor,
  CancelStageCommand,
  ConfigService,
  FlowEngine,
  GateChain,
  HITLOrchestrator,
  HookRuntime,
  Observability,
  PauseCommand,
  ProjectTemplateSnapshot,
  QualityArchive,
  RetryStageSignal,
  StageDocumentSource,
  StartWorkflowRequest,
  StartWorkflowResult,
  SubmitDecisionInput,
  ToolExecutor,
  TransitionStageInput,
} from '@dlc/contracts-internal';
import type {
  ArchitectureSchema,
  ArtifactRef,
  Failure,
  FlowTemplate,
  GateReport,
  PipelineJson,
  StageConfig,
  StageContext,
  StageNode,
  StageResult,
  StageSchemaDefinition,
  StageState,
  TemplateRef,
  TraceEvent,
} from '@dlc/contracts';
import { CONTRACT_VERSION, shouldRequestHumanGate } from '@dlc/contracts';
import { createHash } from 'node:crypto';
import { DEFAULT_TEMPLATE } from './default-template.js';
import {
  StageNotFoundError,
  StateGuardError,
  TemplateValidationError,
  WorkflowNotFoundError,
} from './errors.js';
import { regeneratePipeline } from './pipeline-regenerator.js';
import { bumpVersion, compareVersions, StageStateMachine } from './state-machine.js';
import { buildExecutionPlan, isStageReady, type ExecutionPlan } from './template-interpreter.js';
import type { PipelineStateStore } from './pipeline-state-store.js';
import type { AuditRecord, AuditRepository } from './audit-repository.js';
import type { ValidationHistory, ValidationRecord } from './validation-history.js';
import {
  resolveAgentProfile,
  type AgentProfileChain,
  type AgentProfileDefinition,
  type AgentProfileResolution,
} from './agent-profile.js';

/** 引擎构造注入项（除 6 个服务接口外，含可覆写的 namespace / 模板解析 / 时钟，便于测试与多租户）。 */
export interface FlowEngineOptions {
  /** workflowId 命名空间前缀（默认 'dlc'）：workflowId = `${namespace}:${projectId}`。 */
  namespace?: string;
  /** 项目 → 流程模板解析（集成阶段由组合根接线到 orc-config；缺省用内置默认模板）。 */
  resolveTemplate?: (projectId: string) => Promise<FlowTemplate>;
  gateChain: GateChain;
  hitlOrchestrator: HITLOrchestrator;
  artifactStore: ArtifactStore;
  configService: ConfigService;
  toolExecutor: ToolExecutor;
  observability: Observability;
  /** 可注入时钟（测试确定性；默认 ISO now）。 */
  now?: () => string;
  /**
   * 单阶段回退次数上限（防死循环，对应 LangGraph recursion_limit / ChatDev max_iterations /
   * Temporal maximumAttempts）。同一阶段因 rejectToStepKey 回退重跑超过该次数即挂起
   * 提请人工（抛 StateGuardError），不再自动回退。默认 3。
   * E2：注入 resolveReworkLimits 可按阶段（模板）覆盖本全局默认。
   */
  maxRollbacks?: number;
  /**
   * CR 打回次数上限（E1：CR 单独打回上限，独立于 maxRollbacks）。
   * CR 阶段（stageId 含 'code-review' 或节点类型 libraryRef='code-review' 识别）因 verdict=reject 打回
   * （自动回流路径 verdict=reject 映射 GATE_BLOCKED/FAILED retryable，或人工裁决路径
   * submitDecision reject）时**单独计数**；超过该次数即挂起人工不再自动回流/打回开发
   * （防「评审永远不过」死循环），与「回退开发次数」（rollbackCounts，maxRollbacks）
   * 分开计数。默认 3。E2：注入 resolveReworkLimits 可按阶段（模板）覆盖本全局默认。
   */
  maxCrRejects?: number;
  /**
   * 小循环自动回流（#2）：true 时开启「CR/测试失败免人工自动打回 dev 重跑」。
   * cr 产出 CodeReviewResult.verdict=reject（映射 GATE_BLOCKED/FAILED）、
   * test 产出 TestResultReport.failed>0（映射 FAILED/GATE_BLOCKED）且失败可重试
   * （failure.retryable=true）时，若阶段节点配置了 rejectToStepKey，applyResult
   * 自动 rollbackTo(rejectToStepKey) 重跑（audit action='rollback'），受 maxRollbacks
   * 防死循环（超限挂起人工，不再自动回退）。默认 false = 保持人工 submitDecision
   * 打回（向后兼容）。
   */
  autoRework?: boolean;
  /**
   * 可选：pipeline 状态快照持久化（读模型外置第三步，project_snapshot）。
   * 缺省 undefined = 不持久化（向后兼容，现有用例零改动）。注入后每次状态变更
   * 都外置最新 PipelineJson 快照（投影，非执行源；断点续跑仍归 Temporal）。
   */
  pipelineStateStore?: PipelineStateStore;
  /**
   * 可选：审计日志仓储（append-only，真实 DB 接线第四步，N-08 审计要求，audit_log）。
   * 缺省 undefined = 不审计（向后兼容，现有用例零改动）。注入后关键动作
   * （启动/落态/决策/重跑/暂停）append 审计记录；append 失败只记日志不阻断主流程
   * （审计旁路，与观测 emit() 同风格）。
   */
  auditRepository?: AuditRepository;
  /**
   * 可选：校验历史（缺口⑤：append-only 校验留痕，门禁 block/pass/flag + transitionStage
   * post hook 自检）。缺省 undefined = 不记录（向后兼容，现有用例零改动）。注入后每次
   * 校验 append 一条 ValidationRecord；append 失败只记日志不阻断主流程（校验历史是
   * **旁路**，append-only，与 audit()/emit() 同风格）。
   */
  validationHistory?: ValidationHistory;
  /**
   * 可选：产物质量档案（M-QA-01，WBS 4.4：质量档案 + 学习闭环输入）。
   * 缺省 undefined = 不记录（向后兼容，现有用例零改动）。注入后每个阶段终态
   * （done/blocked/failed）append 一条质量记录（BHS + 成败）；写入失败只记日志
   * 不阻断主流程（质量档案是**旁路**，append-only，与 audit()/emit() 同风格）。
   */
  qualityArchive?: QualityArchive;
  /**
   * 可选：阶段 hook 执行器（M-HOOK-01，StageConfig.prevHooks / postHooks 的运行时执行）。
   * 缺省 undefined = 不执行 hook（向后兼容，现有用例零改动）。注入后 runStage 在
   * 产物生成前跑 pre hooks、生成后跑 post hooks；任一 hook 不 ok → 阻断
   * （StageResult.status='GATE_BLOCKED'，failure.code=HOOK_PRE_BLOCKED / HOOK_POST_BLOCKED）。
   */
  hookRuntime?: HookRuntime;
  /**
   * 可选：promptRef 解析器（ADR-014 D3-1）：StageConfig.promptRef → 四段 promptPack。
   * 纯函数注入（组合根用 @dlc/prompt-library 的 resolvePromptPack 接线：解析模板 →
   * assertTeamUsable → 组 promptPack）；缺省 undefined 且阶段配置了 promptRef → 抛错
   * （配置了提示词却没人解析，静默回落内置模板等于配置没生效）。
   */
  resolvePromptPack?: (promptRef: string, stageId: string) => Promise<NonNullable<StageContext['promptPack']>>;
  /**
   * 可选：阶段文档源（M-DOC-01，人上传的阶段文档正文）。
   * 缺省 undefined = 不读文档（向后兼容）。注入后 buildStageContext 把上游阶段的
   * 最新文档正文填进 StageContext.documents，供 AI 读上游文档 / 校验查文档。
   */
  stageDocumentSource?: StageDocumentSource;
  /**
   * 门控调度开关（阶段 2）：true 时 manual 阶段不自动 advance，停在 pending 等
   * 「上传文档 + transitionStage 手动流转」；false（默认）时保持全自动（向后兼容）。
   * 生产组合根（compose.ts）显式设 true 走门控；测试 harness 默认 false。
   */
  gateManualStages?: boolean;
  /**
   * 可选：下游阶段「按需附带上游产物」的产物类型筛选器（缺口⑥ MVP）。
   * 纯函数注入：给定 stageId，返回该阶段需要的上游产物 type 白名单；
   * buildStageContext 收集 stageInputs 时只保留 `artifact.type ∈ 白名单` 的产物；
   * 返回 undefined / 空数组 = 全量附带（默认行为，向后兼容）。
   * 注：模板级声明字段（StageConfigOverride 加 requiredUpstreamTypes）留契约解冻后
   * （见文件头注释）；MVP 阶段由组合根按模板/项目接线此纯函数。
   */
  resolveStageInputFilter?: (stageId: string) => string[] | undefined;
  /**
   * C1：读当前阶段的 schema 定义文件（StageSchemaDefinition，给 AI 的结构化定义）。
   * 纯函数注入：给定 stageId，返回该阶段的 schema 定义（默认一套 + 负责人可覆盖）。
   * buildStageContext 填 StageContext.stageSchema，供 sidecar 按定义交接结构化信息。
   */
  stageSchemaSource?: (stageId: string) => Promise<StageSchemaDefinition | undefined>;
  /**
   * C2：读阶段负责人用户名（架构/设计阶段负责人 → commit 作者 author，邮箱 username@pkfare.com）。
   * 纯函数注入：给定 stageId + projectId，返回负责人用户名。buildStageContext 填 archSchema.author。
   */
  stageOwnerSource?: (stageId: string, projectId: string) => Promise<string | undefined>;
  /**
   * 可选：打回/回退次数按阶段（模板）可配置（E2，MVP）。
   * 纯函数注入：给定 stageId 返回该阶段的回退上限覆盖 `{maxRollbacks, maxCrRejects}`，
   * 字段缺省 = 回退引擎全局默认（FlowEngineOptions.maxRollbacks / maxCrRejects）；
   * 返回 undefined = 全部走全局默认（向后兼容）。
   * 注：StageConfigOverride 无 reworkLimits 字段（契约冻结，零 schema 变更），MVP 由
   * 组合根按模板/阶段库（orc-config stage-library.ts 的 reworkLimits +
   * createReworkLimitsResolver）接线此纯函数；模板级声明字段留契约解冻后。
   */
  resolveReworkLimits?: (
    stageId: string,
  ) => { maxRollbacks?: number; maxCrRejects?: number } | undefined;
  /**
   * Agent Profile 源（段 A）：给定 projectId + stageId，返回单值选择链
   * （人工本次 / 需求×阶段 / 团队默认 / 全局默认）。缺省 undefined = 不解析
   * （向后兼容，sidecar 回落 env 全局默认）。
   */
  agentProfileSource?: (projectId: string, stageId: string) => Promise<AgentProfileChain | null>;
  /**
   * Agent Profile 目录：profileId → {agentId, modelId}。resolveAgentProfile 用它展开决议。
   * 缺省 undefined = 无法展开（resolve 返回 null → 回落 env）。
   */
  agentProfileCatalog?: Record<string, AgentProfileDefinition>;
  /**
   * token 预算熔断（ADR-015 P1 补齐，内存引擎版）：阶段级结算，累计 tokens 超过上限就整条
   * 按 aborted.by='budget' 收口；未设 = 永不熔断。Temporal 引擎按 workflow 输入 tokenBudget。
   */
  tokenBudget?: number;
}

/** 运行中的 workflow 内存注册表（P1 模拟 Temporal workflow；集成阶段换真实执行体）。 */
export interface WorkflowRuntime {
  workflowId: string;
  projectId: string;
  templateRef: TemplateRef;
  snapshot: ProjectTemplateSnapshot;
  plan: ExecutionPlan;
  stages: Record<string, StageState>;
  /** 暂停中的阶段（观测反向控制；StageState 无 paused 态，见 REPORT.md TODO(seams)）。 */
  pausedStages: Set<string>;
  /** 已处理命令 requestId（AT-5 幂等）。 */
  processedRequests: Set<string>;
  /** ADR-015：整条放弃留痕（存在即终态，引擎不再调度）。 */
  aborted?: PipelineJson['aborted'];
  /** ADR-015 P1：已结算 token 累计（仅本内存 workflow 运行时，阶段级结算）。 */
  tokensSpent: number;
  /** 回退目标阶段 → 已回退次数（rejectToStepKey 防死循环阈值）。 */
  rollbackCounts: Map<string, number>;
  /** CR 阶段 → 已打回次数（E1：verdict=reject 自动回流 / 人工 reject 裁决，独立于 rollbackCounts）。 */
  crRejectCounts: Map<string, number>;
  startedAt: string;
}

const DEFAULT_NAMESPACE = 'dlc';

/**
 * ADR-015 P0：取消/放弃的落态规则（与 @dlc/worker 的 workflow-logic.canceledState /
 * abortedState 保持同一语义；两处独立实现是刻意的——orc-flow 不能依赖 worker 包）。
 * 复用 `failed` 而非新增状态：状态机/终态判定/前端分支零改动，retryStage 天然可重做。
 */
const TERMINAL_STATUSES: ReadonlySet<StageState['status']> = new Set([
  'done',
  'skipped',
  'blocked',
  'failed',
]);

const CANCEL_CODE_BY_ACTOR: Record<CancelActor, string> = {
  user: 'USER_CANCELED',
  budget: 'BUDGET_EXCEEDED',
  scale_in: 'SCALE_IN_INTERRUPTED',
};

function cancelStageState(
  stage: StageState,
  by: CancelActor,
  reason: string | undefined,
  now: string,
): StageState {
  return {
    ...stage,
    status: 'failed',
    failure: {
      code: CANCEL_CODE_BY_ACTOR[by],
      reason: reason?.trim() || `阶段被取消（canceledBy=${by}），本轮结果作废`,
      retryable: true,
      occurredAt: now,
      canceledBy: by,
    },
    updatedAt: now,
  };
}

function abortedStageState(
  stage: StageState,
  by: 'user' | 'budget',
  now: string,
): StageState {
  return {
    ...stage,
    status: 'failed',
    failure: {
      code: 'PIPELINE_ABORTED',
      reason: '整条 pipeline 已被放弃，本阶段未执行',
      retryable: false,
      occurredAt: now,
      canceledBy: by,
    },
    updatedAt: now,
  };
}

export class FlowEngineImpl implements FlowEngine {
  private readonly machine = new StageStateMachine();
  private readonly workflows = new Map<string, WorkflowRuntime>();
  private readonly namespace: string;
  private readonly resolveTemplate: (projectId: string) => Promise<FlowTemplate>;
  private readonly gateChain: GateChain;
  private readonly hitlOrchestrator: HITLOrchestrator;
  private readonly artifactStore: ArtifactStore;
  private readonly configService: ConfigService;
  private readonly toolExecutor: ToolExecutor;
  private readonly observability: Observability;
  private readonly now: () => string;
  private readonly pipelineStateStore: PipelineStateStore | undefined;
  private readonly auditRepository: AuditRepository | undefined;
  private readonly validationHistory: ValidationHistory | undefined;
  private readonly qualityArchive: QualityArchive | undefined;
  private readonly hookRuntime: HookRuntime | undefined;
  private readonly resolvePromptPack:
    | ((promptRef: string, stageId: string) => Promise<NonNullable<StageContext['promptPack']>>)
    | undefined;
  private readonly stageDocumentSource: StageDocumentSource | undefined;
  private readonly gateManualStages: boolean;
  private readonly maxRollbacks: number;
  private readonly maxCrRejects: number;
  private readonly autoRework: boolean;
  private readonly resolveStageInputFilter:
    | ((stageId: string) => string[] | undefined)
    | undefined;
  private readonly resolveReworkLimits:
    | ((stageId: string) => { maxRollbacks?: number; maxCrRejects?: number } | undefined)
    | undefined;
  private readonly stageSchemaSource:
    | ((stageId: string) => Promise<StageSchemaDefinition | undefined>)
    | undefined;
  private readonly stageOwnerSource:
    | ((stageId: string, projectId: string) => Promise<string | undefined>)
    | undefined;
  private readonly agentProfileSource:
    | ((projectId: string, stageId: string) => Promise<AgentProfileChain | null>)
    | undefined;
  private readonly agentProfileCatalog: Record<string, AgentProfileDefinition> | undefined;
  private readonly tokenBudget: number | undefined;
  /** 校验历史记录 id 的进程内单调计数器（vh-<seq>，缺口⑤）。 */
  private validationSeq = 0;

  constructor(options: FlowEngineOptions) {
    this.namespace = options.namespace ?? DEFAULT_NAMESPACE;
    this.resolveTemplate = options.resolveTemplate ?? (async () => DEFAULT_TEMPLATE);
    this.gateChain = options.gateChain;
    this.hitlOrchestrator = options.hitlOrchestrator;
    this.artifactStore = options.artifactStore;
    this.configService = options.configService;
    this.toolExecutor = options.toolExecutor;
    this.observability = options.observability;
    this.now = options.now ?? (() => new Date().toISOString());
    this.pipelineStateStore = options.pipelineStateStore;
    this.auditRepository = options.auditRepository;
    this.validationHistory = options.validationHistory;
    this.qualityArchive = options.qualityArchive;
    this.hookRuntime = options.hookRuntime;
    this.resolvePromptPack = options.resolvePromptPack;
    this.stageDocumentSource = options.stageDocumentSource;
    this.gateManualStages = options.gateManualStages ?? false;
    this.maxRollbacks = options.maxRollbacks ?? 3;
    this.maxCrRejects = options.maxCrRejects ?? 3;
    this.autoRework = options.autoRework ?? false;
    this.resolveStageInputFilter = options.resolveStageInputFilter;
    this.resolveReworkLimits = options.resolveReworkLimits;
    this.stageSchemaSource = options.stageSchemaSource;
    this.stageOwnerSource = options.stageOwnerSource;
    this.agentProfileSource = options.agentProfileSource;
    this.agentProfileCatalog = options.agentProfileCatalog;
    this.tokenBudget = options.tokenBudget;
  }

  // =========================================================================
  // FlowEngine 接口（I-08 启动 / I-07 重跑 / I-06 决策 / I-09 暂停）
  // =========================================================================

  /** 启动工作流。二次 start → alreadyRunning=true（REJECT_DUPLICATE，不新建执行）。 */
  async start(req: StartWorkflowRequest): Promise<StartWorkflowResult> {
    const workflowId = this.workflowId(req.projectId);
    if (this.workflows.has(workflowId)) {
      // 防双跑：返回原 handle，不重复实例化（模拟 Temporal REJECT_DUPLICATE）。
      return { workflowId, alreadyRunning: true };
    }

    const template = await this.resolveTemplate(req.projectId);
    const validation = await this.configService.validate(template);
    if (!validation.valid) {
      throw new TemplateValidationError(`模板校验失败: ${validation.errors.join('; ')}`);
    }
    const snapshot = await this.configService.mergeAndLock({
      projectId: req.projectId,
      templateRef: { id: template.id, version: template.version },
    });
    // Kahn 拓扑排序 + 环检测（F-1005 #1/#2）。
    const plan = buildExecutionPlan({
      id: snapshot.templateRef.id,
      version: snapshot.templateRef.version,
      nodes: snapshot.nodes,
    });

    const now = this.now();
    const stages: Record<string, StageState> = {};
    for (const node of snapshot.nodes) {
      stages[node.stageId] = this.machine.createInitial(node, now);
    }

    const runtime: WorkflowRuntime = {
      workflowId,
      projectId: req.projectId,
      templateRef: snapshot.templateRef,
      snapshot,
      plan,
      stages,
      pausedStages: new Set(),
      processedRequests: new Set(),
      rollbackCounts: new Map(),
      crRejectCounts: new Map(),
      tokensSpent: 0,
      startedAt: now,
    };
    this.workflows.set(workflowId, runtime);
    await this.audit(runtime, { action: 'workflow-start', actor: 'system' });
    // 初始快照（全部 pending/skipped）落库：start 即外置，控制面可立即看到项目已启动。
    await this.persist(runtime);

    // 驱动调度：跑所有就绪阶段直至无进展。
    await this.advance(runtime);
    return { workflowId, alreadyRunning: false };
  }

  /** 重跑信号（I-07）：仅 failed/blocked 可显式重执行；attempts+1；requestId 幂等。 */
  async retryStage(signal: RetryStageSignal): Promise<void> {
    const runtime = this.requireWorkflow(signal.projectId);
    const stage = this.requireStage(runtime, signal.stageId);
    if (runtime.processedRequests.has(signal.requestId)) return; // AT-5 幂等（先于状态守卫）
    if (runtime.pausedStages.has(signal.stageId)) {
      throw new StateGuardError(`阶段 ${signal.stageId} 已暂停，需先 resume 才能重试`);
    }
    if (stage.status !== 'failed' && stage.status !== 'blocked') {
      throw new StateGuardError(
        `retry-stage 仅允许 failed/blocked，当前 ${signal.stageId}=${stage.status}`,
      );
    }
    runtime.processedRequests.add(signal.requestId);
    await this.audit(runtime, {
      action: 'retry-stage',
      actor: 'system',
      stageId: signal.stageId,
      requestId: signal.requestId,
      reason: signal.reason,
    });

    runtime.stages[signal.stageId] = this.machine.retry(stage, signal.reason, this.now());
    await this.runStage(runtime, signal.stageId, signal.reason);
    await this.advance(runtime);
    await this.persist(runtime); // 重试落态后快照外置
  }

  /** 提交人工决策（I-06）：approve 放行 / reject / request-changes 打回循环；requestId 幂等。 */
  async submitDecision(input: SubmitDecisionInput): Promise<void> {
    const runtime = this.requireWorkflow(input.projectId);
    const stage = this.requireStage(runtime, input.stageId);
    if (runtime.processedRequests.has(input.requestId)) return; // AT-5 幂等（先于状态守卫）
    if (stage.status !== 'needs-review' && stage.status !== 'back-to-spec-pending') {
      throw new StateGuardError(
        `决策仅对 needs-review / back-to-spec-pending 阶段有效，当前 ${input.stageId}=${stage.status}`,
      );
    }
    runtime.processedRequests.add(input.requestId);
    await this.audit(runtime, {
      action: input.decision.decision,
      actor: input.decision.reviewer,
      stageId: input.stageId,
      requestId: input.requestId,
      decision: input.decision.decision,
      reason: input.decision.comment,
    });

    const now = this.now();
    // back-to-spec-pending：不可重试失败挂起后的 Spec 修订人拍板（approve 回流重做 / 其余终止）。
    if (stage.status === 'back-to-spec-pending') {
      if (input.decision.decision === 'approve') {
        runtime.stages[input.stageId] = this.machine.resumeBackToSpec(stage, now);
        await this.runStage(runtime, input.stageId, input.decision.comment);
      } else {
        runtime.stages[input.stageId] = this.machine.terminateBackToSpec(stage, now);
      }
      await this.advance(runtime);
      await this.persist(runtime);
      return;
    }
    switch (input.decision.decision) {
      case 'approve': {
        runtime.stages[input.stageId] = this.machine.approve(stage, now);
        await this.emit(runtime, 'human-gate', input.stageId, 'done', {
          decision: 'approve',
          reviewer: input.decision.reviewer,
        });
        await this.advance(runtime);
        break;
      }
      case 'request-changes':
      case 'reject': {
        const node = runtime.snapshot.nodes.find((n) => n.stageId === input.stageId);
        // E1：CR 阶段因 verdict=reject 打回（人工裁决路径：submitDecision reject）单独计数，
        // 独立于「回退开发次数」（rollbackCounts/maxRollbacks）。超过 maxCrRejects →
        // 抛 StateGuardError 提请人工介入（不再打回重跑，防「评审永远不过」死循环）。
        if (input.decision.decision === 'reject' && isCrStage(node)) {
          const limits = this.reworkLimitsFor(input.stageId);
          const crCount = (runtime.crRejectCounts.get(input.stageId) ?? 0) + 1;
          runtime.crRejectCounts.set(input.stageId, crCount);
          if (crCount > limits.maxCrRejects) {
            throw new StateGuardError(
              `CR 阶段 ${input.stageId} 打回次数已达上限 ${limits.maxCrRejects}，请人工介入（评审持续不过）`,
            );
          }
        }
        const rejectTarget = node?.rejectToStepKey;
        if (rejectTarget !== undefined && rejectTarget !== input.stageId) {
          // 回退阶段点（rejectToStepKey）：如 test 失败回退 dev（跳过中间的 code-review），
          // 重置「目标阶段 → 当前阶段」区间为 pending，从目标阶段重新驱动（有环图条件边语义）。
          await this.rollbackTo(runtime, input.stageId, rejectTarget, input.decision.comment);
        } else {
          // 缺省：重做当前阶段（打回循环，attempts+1 由状态机记录）。
          const returned =
            input.decision.decision === 'reject'
              ? this.machine.reject(stage, input.decision.comment, now)
              : this.machine.requestChanges(stage, input.decision.comment, now);
          runtime.stages[input.stageId] = returned;
          await this.emit(runtime, 'human-gate', input.stageId, 'in-progress', {
            decision: input.decision.decision,
            reviewer: input.decision.reviewer,
          });
          await this.runStage(runtime, input.stageId, input.decision.comment);
        }
        await this.advance(runtime);
        break;
      }
    }
    await this.persist(runtime); // 决策落态后快照外置（approve 放行 / 打回重执行均已推进）
  }

  /**
   * 手动流转 manual 阶段（门控调度，阶段 2）：
   * 人上传文档后触发 → **prev hook 前置校验（B2：查上游文档，进入阶段一次性前置校验）** →
   * post hook 自检（校验人上传的本阶段文档，每次流转后置校验）→ 通过落 done → advance
   * 推进下游。不跑 AI 执行体（manual 阶段的产物是人上传的文档）。
   * 语义：「进入阶段一次性前置校验 + 每次流转后置校验」——prev hooks 校验上游文档就绪
   * （进入本阶段的门槛），post hooks 校验本阶段上传文档合规（流转放行的门槛）。
   * 仅 pending + mode=manual 阶段可流转；requestId 幂等。
   */
  async transitionStage(input: TransitionStageInput): Promise<void> {
    const runtime = this.requireWorkflow(input.projectId);
    const stage = this.requireStage(runtime, input.stageId);
    if (runtime.processedRequests.has(input.requestId)) return; // AT-5 幂等
    if (stage.status !== 'pending') {
      throw new StateGuardError(
        `transition 仅允许 pending 阶段，当前 ${input.stageId}=${stage.status}`,
      );
    }
    const node = runtime.plan.nodes.get(input.stageId);
    if (node?.mode !== 'manual') {
      throw new StateGuardError(
        `transition 仅允许 manual 阶段（门控调度），当前 ${input.stageId} mode=${node?.mode ?? 'unknown'}`,
      );
    }
    runtime.processedRequests.add(input.requestId);
    await this.audit(runtime, {
      action: 'stage-transition',
      actor: 'human',
      stageId: input.stageId,
      requestId: input.requestId,
    });

    const cfg = await this.configService.resolveStageConfig({
      snapshot: runtime.snapshot,
      stageId: input.stageId,
    });
    const now = this.now();

    // 先 start（pending→in-progress）：prev/post hook 自检与落态都要求非 pending（与 runStage
    // 同语义；自检不通过时 block 从 in-progress 转移——修复原实现 block(pending) 被状态机拒绝的问题）。
    const running = this.machine.start(stage, now);
    runtime.stages[input.stageId] = running;

    // B2 前置校验：进入 manual 阶段前先跑 prev hooks 自检（查上游文档）。
    // 若注入 hookRuntime 且该阶段配置了 prevHooks，任一 hook 不 ok → blocked **不流转**
    // （failure.code=HOOK_PRE_BLOCKED，与 runStage 的 pre hook 阻断语义一致）。
    // prevHookValidated 标记本轮确实发生了前置校验（有 prevHooks 才留痕 pass/block，缺口⑤）。
    let prevHookValidated = false;
    if (this.hookRuntime !== undefined && cfg.prevHooks && cfg.prevHooks.length > 0) {
      prevHookValidated = true;
      const upstreamDocs = await this.collectUpstreamDocuments(runtime, input.stageId);
      const res = await this.hookRuntime.runHooks('pre', input.stageId, {
        artifacts: upstreamDocs.map((d) => d.content),
      });
      const findings = res.findings ?? [];
      const auditOnly = this.resolveHookGateMode(cfg) === 'audit-only';
      if (!res.ok || (findings.length > 0 && !auditOnly)) {
        const reasons = res.ok ? findings : res.violations;
        const code = res.ok ? 'TEAM_CHECK_BLOCKED' : 'HOOK_PRE_BLOCKED';
        runtime.stages[input.stageId] = this.machine.block(
          running,
          { code, reason: reasons.join('; '), retryable: true },
          now,
        );
        await this.emit(runtime, 'gate', input.stageId, 'blocked', { decidedBy: 'hook' });
        await this.recordValidation(runtime, input.stageId, {
          outcome: 'block',
          violations: [...reasons],
          decidedBy: 'hook',
        });
        await this.emit(runtime, 'stage-end', input.stageId, 'blocked');
        await this.persist(runtime);
        return;
      }
      if (findings.length > 0) {
        await this.emit(runtime, 'gate', input.stageId, 'flagged', {
          decidedBy: 'team-check',
          gateMode: 'audit-only',
          findings,
        });
      }
    }

    // post hook 自检：校验人上传的文档（若注入 hookRuntime 且该阶段配置了 postHooks）。
    // postHookValidated 标记本轮确实发生了校验（有 postHooks 才留痕 pass，缺口⑤）。
    let postHookValidated = false;
    if (this.hookRuntime !== undefined && cfg.postHooks && cfg.postHooks.length > 0) {
      postHookValidated = true;
      const docs = await this.collectStageDocuments(runtime, input.stageId);
      const res = await this.hookRuntime.runHooks('post', input.stageId, {
        artifacts: docs.map((d) => d.content),
      });
      const findings = res.findings ?? [];
      const auditOnly = this.resolveHookGateMode(cfg) === 'audit-only';
      if (!res.ok || (findings.length > 0 && !auditOnly)) {
        const reasons = res.ok ? findings : res.violations;
        const code = res.ok ? 'TEAM_CHECK_BLOCKED' : 'HOOK_POST_BLOCKED';
        runtime.stages[input.stageId] = this.machine.block(
          running,
          { code, reason: reasons.join('; '), retryable: true },
          now,
        );
        await this.emit(runtime, 'gate', input.stageId, 'blocked', { decidedBy: 'hook' });
        await this.recordValidation(runtime, input.stageId, {
          outcome: 'block',
          violations: [...reasons],
          decidedBy: 'hook',
        });
        await this.emit(runtime, 'stage-end', input.stageId, 'blocked');
        await this.persist(runtime);
        return;
      }
      if (findings.length > 0) {
        await this.emit(runtime, 'gate', input.stageId, 'flagged', {
          decidedBy: 'team-check',
          gateMode: 'audit-only',
          findings,
        });
      }
    }

    // ---- 真 L1/L2/L3 门禁（GateChain，挂载点：人上传文档后流转）：manual 阶段配置了 gates 时，
    // 把本阶段文档派生为 ArtifactRef 跑 GateChain 责任链（block → 阻断流转；pass/flag → 放行，flag 留痕标红）。
    let gateArtifacts: ArtifactRef[] = [];
    if ((cfg.gates ?? []).length > 0) {
      const ctx = await this.buildStageContext(runtime, input.stageId);
      const docs = await this.collectStageDocuments(runtime, input.stageId);
      gateArtifacts = this.buildRefsFromDocs(docs, input.stageId);
      // 落产物内容到 ArtifactStore（Claim Check），使 L2/L3 内容规则与真实 LLM 能 resolve 正文；
      // 失败静默降级为"内容不可解析"，门禁回退元数据面启发式（旁路不阻断）。
      for (let i = 0; i < gateArtifacts.length; i++) {
        const ref = gateArtifacts[i]!;
        const content = docs[i]?.content;
        if (content !== undefined) {
          try {
            await this.artifactStore.put({ ref, content });
          } catch {
            // 旁路：内容落库失败不阻断门禁判定（与 evidence 写入同风格）。
          }
        }
      }
      const report = await this.gateChain.run({
        projectId: runtime.projectId,
        stageId: input.stageId,
        stageConfig: cfg,
        stageContext: ctx,
        artifacts: gateArtifacts,
        traceId: ctx.traceId,
      });
      if (report.decision === 'block') {
        runtime.stages[input.stageId] = this.machine.block(
          running,
          { code: 'GATE_BLOCKED', reason: this.gateReportReason(report), retryable: true },
          now,
        );
        await this.emit(runtime, 'gate', input.stageId, 'blocked', { decidedBy: report.decidedBy });
        await this.recordValidation(runtime, input.stageId, {
          outcome: 'block',
          violations: this.gateReportViolations(report),
          decidedBy: report.decidedBy,
        });
        await this.emit(runtime, 'stage-end', input.stageId, 'blocked');
        await this.persist(runtime);
        return;
      }
      await this.recordValidation(runtime, input.stageId, {
        outcome: report.decision === 'flag' ? 'flag' : 'pass',
        violations: this.gateReportViolations(report),
        decidedBy: report.decidedBy,
      });
    }

    // 通过 → done（manual 阶段无 AI 产物；配置门禁时把派生 ArtifactRef 落为阶段产物供下游 based_on/drift 对齐）。
    runtime.stages[input.stageId] = this.machine.complete({ ...running, artifacts: gateArtifacts }, now);
    await this.emit(runtime, 'stage-end', input.stageId, 'done');
    await this.audit(runtime, { action: 'stage-done', actor: 'human', stageId: input.stageId });
    // 任一自检发生（prev 或 post）即留痕 pass（单条记录，缺口⑤）。
    if (prevHookValidated || postHookValidated) {
      await this.recordValidation(runtime, input.stageId, {
        outcome: 'pass',
        violations: [],
        decidedBy: 'hook',
      });
    }
    await this.advance(runtime);
    await this.persist(runtime);
  }

  /** manual 阶段文档 → ArtifactRef（L1 基础契约检查 + 下游 based_on/drift 对齐的最小产物形态） */
  private buildRefsFromDocs(
    docs: { stageId: string; title: string; content: string }[],
    stageId: string,
  ): ArtifactRef[] {
    const type = this.docRefType(stageId);
    const now = this.now();
    return docs.map((d) => {
      const checksum = createHash('sha256').update(d.content, 'utf8').digest('hex');
      const artifactId = `stage-doc:${stageId}:${checksum.slice(0, 12)}`;
      return {
        artifactId,
        type,
        stage: stageId,
        version: 'v1',
        uri: `stage-doc://${stageId}/${artifactId}`,
        checksum,
        metaHeader: {
          type,
          stage: stageId,
          generated_at: now,
          contractVersion: CONTRACT_VERSION,
          based_on: {},
        },
      };
    });
  }

  /** 阶段 → 产物 type（文档驱动 SDLC：prepare 归类 doc；需求/架构/测试按其产物语义） */
  private docRefType(stageId: string): ArtifactRef['type'] {
    switch (stageId) {
      case 'requirement':
        return 'req-doc';
      case 'architecture':
        return 'arch-doc';
      case 'test-case':
        return 'test-case';
      case 'test-strategy':
        return 'test-strategy';
      case 'develop':
        return 'code';
      default:
        return 'doc';
    }
  }

  /** 门禁报告违规明细（L1 errors + L2 violations） */
  private gateReportViolations(report: GateReport): string[] {
    return [...(report.l1?.errors ?? []), ...(report.l2?.violations ?? [])];
  }

  /** 门禁阻断理由（人可读） */
  private gateReportReason(report: GateReport): string {
    const v = this.gateReportViolations(report);
    return `[${report.decidedBy}] ${v.join('; ') || '门禁未通过'}`;
  }

  /** 读上游阶段（dependsOn）人上传的文档正文（B2：transitionStage 前置校验，prev hooks 查上游文档）。 */
  private async collectUpstreamDocuments(
    runtime: WorkflowRuntime,
    stageId: string,
  ): Promise<{ stageId: string; title: string; content: string }[]> {
    if (this.stageDocumentSource === undefined) return [];
    const docs: { stageId: string; title: string; content: string }[] = [];
    for (const dep of runtime.plan.nodes.get(stageId)?.dependsOn ?? []) {
      try {
        docs.push(...(await this.stageDocumentSource.listByStage(runtime.projectId, dep.nodeId)));
      } catch {
        // 文档源不可用：静默降级为空（旁路，不阻断主流程，与 collectStageDocuments 同风格）。
      }
    }
    return docs;
  }

  /** 读当前阶段人上传的文档正文（供 transitionStage 的 post hook 自检）。 */
  private async collectStageDocuments(
    runtime: WorkflowRuntime,
    stageId: string,
  ): Promise<{ stageId: string; title: string; content: string }[]> {
    if (this.stageDocumentSource === undefined) return [];
    try {
      return await this.stageDocumentSource.listByStage(runtime.projectId, stageId);
    } catch {
      return [];
    }
  }

  /** 应用暂停/恢复命令（I-09，观测侧唯一反向控制），经状态守卫。 */
  async applyPause(cmd: PauseCommand): Promise<void> {
    const runtime = this.requireWorkflow(cmd.projectId);
    const stage = this.requireStage(runtime, cmd.stageId);
    if (cmd.action === 'pause') {
      if (stage.status !== 'in-progress') {
        throw new StateGuardError(
          `pause 仅允许 in-progress 阶段，当前 ${cmd.stageId}=${stage.status}`,
        );
      }
      runtime.pausedStages.add(cmd.stageId); // Set 天然幂等
    } else {
      if (!runtime.pausedStages.has(cmd.stageId)) {
        throw new StateGuardError(`阶段 ${cmd.stageId} 未处于暂停状态，无法 resume`);
      }
      runtime.pausedStages.delete(cmd.stageId);
    }
    await this.emit(runtime, 'stage-end', cmd.stageId, cmd.action, { reason: cmd.reason });
    await this.audit(runtime, {
      action: cmd.action,
      actor: 'system',
      stageId: cmd.stageId,
      reason: cmd.reason,
    });
    await this.persist(runtime); // 暂停/恢复后刷新快照（paused 为引擎内存态，StageState 无该列，快照内容不变）
  }

  // =========================================================================
  // ADR-015 P0 干预：取消阶段 / 放弃整条（内存引擎版）
  // =========================================================================
  //
  // 语义与 @dlc/worker 的 workflow 实现保持一致（落态规则同构）；差异在「取消怎么送达」：
  // 内存引擎的阶段执行是同步 await，没有在飞 activity 可取消，所以取消等价于
  // 「立即落终态 + 不推进 + 不再调度」。真实 Temporal 模式下由 signal 取消 CancellationScope
  // 让 activity 收到取消（见 packages/worker/src/workflows.ts 的 cancelStage / abortPipeline）。
  async cancelStage(cmd: CancelStageCommand): Promise<void> {
    const runtime = this.requireWorkflow(cmd.projectId);
    const stage = this.requireStage(runtime, cmd.stageId);
    if (runtime.processedRequests.has(cmd.requestId)) return; // AT-5 幂等
    if (runtime.aborted !== undefined) return; // 整条已放弃 → no-op
    if (TERMINAL_STATUSES.has(stage.status)) return; // 终态幂等
    runtime.processedRequests.add(cmd.requestId);
    const by: CancelActor = cmd.by ?? 'user';
    const now = this.now();
    runtime.stages[cmd.stageId] = cancelStageState(stage, by, cmd.reason, now);
    runtime.pausedStages.delete(cmd.stageId);
    await this.emit(runtime, 'stage-end', cmd.stageId, 'canceled', { canceledBy: by });
    await this.audit(runtime, {
      action: 'cancel-stage',
      actor: 'system',
      stageId: cmd.stageId,
      requestId: cmd.requestId,
      reason: cmd.reason ?? `canceledBy=${by}`,
    });
    await this.persist(runtime);
  }

  async abortPipeline(cmd: AbortPipelineCommand): Promise<void> {
    const runtime = this.requireWorkflow(cmd.projectId);
    if (runtime.processedRequests.has(cmd.requestId)) return; // AT-5 幂等
    if (runtime.aborted !== undefined) return; // 只认第一次
    runtime.processedRequests.add(cmd.requestId);
    const now = this.now();
    runtime.aborted = {
      by: cmd.by,
      ...(cmd.reason !== undefined ? { reason: cmd.reason } : {}),
      at: now,
    };
    for (const [stageId, stage] of Object.entries(runtime.stages)) {
      if (TERMINAL_STATUSES.has(stage.status)) continue;
      const started = stage.status === 'in-progress' || stage.status === 'needs-review';
      runtime.stages[stageId] = started
        ? cancelStageState(stage, cmd.by, cmd.reason, now)
        : abortedStageState(stage, cmd.by, now);
      runtime.pausedStages.delete(stageId);
    }
    await this.emit(runtime, 'decision', 'pipeline', 'aborted', { by: cmd.by });
    await this.audit(runtime, {
      action: 'abort-pipeline',
      actor: 'system',
      stageId: 'pipeline',
      requestId: cmd.requestId,
      reason: cmd.reason ?? `abortedBy=${cmd.by}`,
    });
    await this.persist(runtime);
  }

  // =========================================================================
  // 只读观测辅助（非接缝方法，供组合根/测试读取运行态）
  // =========================================================================

  /** 重生成当前 pipeline.json 快照（纯函数，stages 为运行时单真相）。 */
  getPipeline(projectId: string): PipelineJson {
    const runtime = this.requireWorkflow(projectId);
    return regeneratePipeline(runtime.projectId, runtime.templateRef, runtime.stages, runtime.aborted);
  }

  /**
   * 只读：返回快照的合并后 StageConfig（含 humanGate.tier 三档，G-04 契约批次），
   * 供控制面展示每个阶段的人工把关档位（auto/conditional/boundary）。未启动项目 → 抛 WorkflowNotFoundError。
   */
  getStageConfigs(projectId: string): Record<string, StageConfig> {
    const runtime = this.requireWorkflow(projectId);
    return runtime.snapshot.stageConfigs;
  }

  /** 运行中 workflow 列表（调试/观测）。 */
  listRunningWorkflows(): string[] {
    return [...this.workflows.keys()];
  }

  /** workflow 是否已实例化（防双跑判定）。 */
  isRunning(projectId: string): boolean {
    return this.workflows.has(this.workflowId(projectId));
  }

  // =========================================================================
  // 内部实现
  // =========================================================================

  private workflowId(projectId: string): string {
    return `${this.namespace}:${projectId}`;
  }

  private requireWorkflow(projectId: string): WorkflowRuntime {
    const runtime = this.workflows.get(this.workflowId(projectId));
    if (runtime === undefined) {
      throw new WorkflowNotFoundError(`workflow 不存在: ${this.workflowId(projectId)}`);
    }
    return runtime;
  }

  private requireStage(runtime: WorkflowRuntime, stageId: string): StageState {
    const stage = runtime.stages[stageId];
    if (stage === undefined) {
      throw new StageNotFoundError(`stage ${stageId} 不在模板中`);
    }
    return stage;
  }

  /**
   * E2：解析某阶段的回退/打回上限（maxRollbacks / maxCrRejects）。
   * 注入的 resolveReworkLimits（按模板/阶段库配置，如 orc-config createReworkLimitsResolver）
   * 按 stageId 覆盖引擎全局默认；返回 undefined / 字段缺省 = 走全局值（向后兼容）。
   */
  private reworkLimitsFor(stageId: string): { maxRollbacks: number; maxCrRejects: number } {
    const override = this.resolveReworkLimits?.(stageId);
    return {
      maxRollbacks: override?.maxRollbacks ?? this.maxRollbacks,
      maxCrRejects: override?.maxCrRejects ?? this.maxCrRejects,
    };
  }

  /** 调度循环：按拓扑序反复扫描，跑所有就绪（readiness 门通过）且未暂停的阶段。 */
  private async advance(runtime: WorkflowRuntime): Promise<void> {
    // ADR-015 P1：进入调度前先看预算（之前阶段已超限时不再启动任何新阶段）。
    if (this.budgetExceeded(runtime) && runtime.aborted === undefined) {
      await this.abortPipelineBudget(runtime);
      return;
    }
    const maxIterations = runtime.plan.orderedStageIds.length + 1;
    let progressed = true;
    let iterations = 0;
    while (progressed && iterations < maxIterations) {
      progressed = false;
      iterations += 1;
      for (const stageId of runtime.plan.orderedStageIds) {
        const state = runtime.stages[stageId];
        if (state === undefined || state.status !== 'pending') continue;
        if (runtime.pausedStages.has(stageId)) continue;
        // 门控调度（阶段 2）：gateManualStages 开启时，manual 阶段不自动跑，停在 pending 等
        // 「上传文档 + transitionStage 手动流转」。
        if (this.gateManualStages && runtime.plan.nodes.get(stageId)?.mode === 'manual') continue;
        if (!isStageReady({ stageId, states: runtime.stages, nodes: runtime.plan.nodes }).ready) {
          continue;
        }
        await this.runStage(runtime, stageId);
        // ADR-015 P1：阶段级结算后立刻判预算，超限即整条收口（不再调度后续阶段）。
        if (this.budgetExceeded(runtime)) {
          await this.abortPipelineBudget(runtime);
          return;
        }
        progressed = true;
      }
    }
  }

  /** 预算是否耗尽（ADR-015 P1）：未设上限 = 永不熔断。 */
  private budgetExceeded(runtime: WorkflowRuntime): boolean {
    return this.tokenBudget !== undefined && runtime.tokensSpent > this.tokenBudget;
  }

  /**
   * 预算熔断收口（内存引擎版，与 worker abortPipelineNow('budget') 同语义）：
   * 先登记 aborted，再把未终态阶段收口——在飞/待裁决 → BUDGET_EXCEEDED + canceledBy='budget'，
   * 未开始 → PIPELINE_ABORTED（retryable:false），并落审计事件。
   */
  private async abortPipelineBudget(runtime: WorkflowRuntime): Promise<void> {
    if (runtime.aborted !== undefined) return; // 幂等：只认第一次
    const reason = `token 预算耗尽：已结算 ${runtime.tokensSpent} > 上限 ${this.tokenBudget}`;
    const now = this.now();
    runtime.aborted = { by: 'budget', reason, at: now };
    for (const [stageId, stage] of Object.entries(runtime.stages)) {
      if (TERMINAL_STATUSES.has(stage.status)) continue;
      const started = stage.status === 'in-progress' || stage.status === 'needs-review';
      runtime.stages[stageId] = started
        ? cancelStageState(stage, 'budget', reason, now)
        : abortedStageState(stage, 'budget', now);
      runtime.pausedStages.delete(stageId);
    }
    await this.emit(runtime, 'decision', 'pipeline', 'aborted', { by: 'budget', reason });
    await this.audit(runtime, {
      action: 'abort-pipeline',
      actor: 'system',
      stageId: 'pipeline',
      reason,
    });
    await this.persist(runtime);
  }

  /** 回退阶段点：重置「目标阶段 → 当前阶段」拓扑区间为 pending，随后由 advance 从目标重新驱动。 */
  private async rollbackTo(
    runtime: WorkflowRuntime,
    fromStageId: string,
    targetStageId: string,
    reason?: string,
  ): Promise<void> {
    const ordered = runtime.plan.orderedStageIds;
    const targetIdx = ordered.indexOf(targetStageId);
    const fromIdx = ordered.indexOf(fromStageId);
    if (targetIdx < 0 || fromIdx < 0 || targetIdx > fromIdx) {
      throw new StateGuardError(
        `非法回退目标: ${targetStageId}（必须在 ${fromStageId} 之前或相同）`,
      );
    }

    // 回退次数阈值（防死循环）：同一目标阶段回退重跑超过 maxRollbacks 即挂起提请人工。
    // E2：上限按目标阶段 resolve（注入 resolveReworkLimits 覆盖全局默认，读模板配置）。
    const count = (runtime.rollbackCounts.get(targetStageId) ?? 0) + 1;
    runtime.rollbackCounts.set(targetStageId, count);
    const limits = this.reworkLimitsFor(targetStageId);
    if (count > limits.maxRollbacks) {
      throw new StateGuardError(
        `阶段 ${targetStageId} 回退次数已达上限 ${limits.maxRollbacks}，请人工介入（疑似死循环）`,
      );
    }

    const now = this.now();
    for (let i = targetIdx; i <= fromIdx; i += 1) {
      const stageId = ordered[i];
      if (stageId === undefined) continue;
      const node = runtime.snapshot.nodes.find((n) => n.stageId === stageId);
      if (node !== undefined) {
        runtime.stages[stageId] = this.machine.createInitial(node, now);
      }
    }
    await this.audit(runtime, {
      action: 'rollback',
      actor: 'system',
      stageId: fromStageId,
      reason: `回退到 ${targetStageId}（第 ${count} 次）${reason ? `: ${reason}` : ''}`,
    });
  }

  /**
   * 小循环自动回流（#2）：CR/测试失败免人工自动打回 dev 重跑，受 maxRollbacks 防死循环；
   * E1：CR 阶段（verdict=reject）打回**单独计数**，超 maxCrRejects 挂起人工不再自动回流。
   *
   * 触发条件（全部满足才自动回流）：
   *  - autoRework 开启（默认 false = 保持人工 submitDecision 打回，向后兼容）；
   *  - 失败可重试（retryable !== false；不可重试失败走 back-to-spec 人工拍板）；
   *  - 阶段节点配置了 rejectToStepKey（回退点，如 cr/test → dev）且非当前阶段自身。
   *
   * 满足则自动 rollbackTo(rejectToStepKey) 复位「目标→当前」区间为 pending 并 advance
   * 重跑（audit action='rollback'，由 rollbackTo 记录）；回退次数超过 maxRollbacks 时
   * rollbackTo 抛 StateGuardError → 捕获后保持当前阶段 failed/blocked **挂起人工**
   * （不再自动回退，防死循环）。
   */
  private async maybeAutoRework(
    runtime: WorkflowRuntime,
    stageId: string,
    failure: NonNullable<StageState['failure']>,
    reason: string,
  ): Promise<void> {
    if (!this.autoRework) return;
    if (failure.retryable === false) return;
    const node = runtime.snapshot.nodes.find((n) => n.stageId === stageId);
    const target = node?.rejectToStepKey;
    if (target === undefined || target === stageId) return;
    // E1：CR 阶段打回单独计数（verdict=reject 自动回流路径）——与 rollbackCounts（回退开发次数）
    // 分开计数；超 maxCrRejects 不再自动回流，当前阶段保持 failed/blocked **挂起人工**。
    if (isCrStage(node)) {
      const limits = this.reworkLimitsFor(stageId);
      const crCount = (runtime.crRejectCounts.get(stageId) ?? 0) + 1;
      runtime.crRejectCounts.set(stageId, crCount);
      if (crCount > limits.maxCrRejects) {
        await this.audit(runtime, {
          action: 'rollback',
          actor: 'system',
          stageId,
          reason: `CR 打回次数超过 maxCrRejects=${limits.maxCrRejects}，挂起人工不再自动回流: ${reason}`,
        });
        return;
      }
    }
    try {
      await this.rollbackTo(runtime, stageId, target, `自动回流: ${reason}`);
      await this.advance(runtime);
      await this.persist(runtime);
    } catch (err) {
      if (err instanceof StateGuardError && err.message.includes('回退次数已达上限')) {
        // 超 maxRollbacks（E2：按目标阶段解析的上限）：自动回流停止，阶段保持 failed/blocked 挂起人工（防死循环）。
        const limits = this.reworkLimitsFor(target);
        await this.audit(runtime, {
          action: 'rollback',
          actor: 'system',
          stageId,
          reason: `自动回流超过 maxRollbacks=${limits.maxRollbacks}，挂起人工: ${err.message}`,
        });
        return;
      }
      throw err;
    }
  }

  /** 执行单个阶段：状态机置 in-progress → pre hooks → 执行（ToolExecutor）→ post hooks → 门禁 → 人工/完成落态。 */
  private async runStage(
    runtime: WorkflowRuntime,
    stageId: string,
    reason?: string,
  ): Promise<void> {
    const current = this.requireStage(runtime, stageId);
    if (current.status === 'pending') {
      runtime.stages[stageId] = this.machine.start(current, this.now());
    }
    // 重执行路径（retry/打回）已由状态机置为 in-progress，直接继续。
    const running = this.requireStage(runtime, stageId);
    if (running.status !== 'in-progress') {
      throw new StateGuardError(
        `runStage 前置条件失败: ${stageId}=${running.status}（应为 pending 或 in-progress）`,
      );
    }

    const cfg = await this.configService.resolveStageConfig({
      snapshot: runtime.snapshot,
      stageId,
    });
    const baseCtx = await this.buildStageContext(runtime, stageId);
    // ADR-014 D3-1：promptRef → team 模板 → promptPack（四段分段包，侧车按 D2 固定顺序拼装）。
    const ctx = await this.attachPromptPack(baseCtx, cfg, stageId);
    await this.emit(runtime, 'stage-start', stageId, 'in-progress', { reason });

    // M-HOOK-01：产物生成前跑 pre hooks（StageConfig.prevHooks）；任一不 ok → 阻断，不进入执行体。
    const preBlocked = await this.runPreHooks(stageId, ctx, cfg, runtime);
    if (preBlocked !== null) {
      await this.applyResult(runtime, stageId, ctx, cfg, preBlocked);
      return;
    }

    const result = await this.toolExecutor.executeStage(ctx, cfg);

    // ADR-015 P1：阶段级预算结算（与 worker workflow 同口径：只结真实产出，取消/放弃不结算；
    // 超限后的整条收口由 advance 在落态后立即执行）。
    runtime.tokensSpent += result.metrics?.tokens ?? 0;

    // M-HOOK-01：产物生成后跑 post hooks（StageConfig.postHooks）；任一不 ok → 阻断（可回退/打回）。
    const postBlocked = await this.runPostHooks(stageId, ctx, cfg, result, runtime);
    await this.applyResult(runtime, stageId, ctx, cfg, postBlocked ?? result);
  }

  /**
   * ADR-014 D3-1：按 StageConfig.promptRef 解析 promptPack 并挂进 StageContext。
   * - 未配置 promptRef：原样返回（零行为变化，侧车回落内置模板）；
   * - 配置了 promptRef 但未注入解析器 / 模板不存在 / 引用平台模板 / 阶段不符：抛错（配置错误，不静默放过）。
   */
  private async attachPromptPack(
    ctx: StageContext,
    cfg: StageConfig,
    stageId: string,
  ): Promise<StageContext> {
    const ref = cfg.promptRef;
    if (ref === undefined || ref.trim() === '') return ctx;
    if (this.resolvePromptPack === undefined) {
      throw new Error(
        `阶段 ${stageId} 配置了 promptRef='${ref}'，但 FlowEngine 未注入 resolvePromptPack（prompt 模板无法解析）`,
      );
    }
    try {
      const promptPack = await this.resolvePromptPack(ref, stageId);
      return { ...ctx, promptPack };
    } catch (err) {
      throw new Error(
        `阶段 ${stageId} 的 promptRef='${ref}' 解析失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** pre hooks：产物生成前执行；任一 hook 不 ok → 返回 GATE_BLOCKED 结果（null = 放行）。 */
  private async runPreHooks(
    stageId: string,
    ctx: StageContext,
    cfg: StageConfig,
    runtime: WorkflowRuntime,
  ): Promise<StageResult | null> {
    if (this.hookRuntime === undefined || !cfg.prevHooks || cfg.prevHooks.length === 0) {
      return null;
    }
    const artifacts = ctx.stageInputs.map((a) => a.uri);
    const res = await this.hookRuntime.runHooks('pre', stageId, {
      artifacts,
      hookIds: cfg.prevHooks,
    });
    if (!res.ok) {
      return {
        status: 'GATE_BLOCKED',
        artifacts: [],
        metrics: { tokens: 0, durationMs: 0, retries: 0 },
        failure: { code: 'HOOK_PRE_BLOCKED', reason: res.violations.join('; '), retryable: true },
      };
    }
    const findings = res.findings ?? [];
    if (findings.length > 0) {
      if (this.resolveHookGateMode(cfg) === 'audit-only') {
        await this.emit(runtime, 'gate', stageId, 'flagged', {
          decidedBy: 'team-check',
          gateMode: 'audit-only',
          findings,
        });
        return null;
      }
      return {
        status: 'GATE_BLOCKED',
        artifacts: [],
        metrics: { tokens: 0, durationMs: 0, retries: 0 },
        failure: { code: 'TEAM_CHECK_BLOCKED', reason: findings.join('; '), retryable: true },
      };
    }
    return null;
  }

  /** post hooks：产物生成后执行；任一 hook 不 ok → 返回 GATE_BLOCKED 结果（null = 放行）。 */
  private async runPostHooks(
    stageId: string,
    ctx: StageContext,
    cfg: StageConfig,
    result: StageResult,
    runtime: WorkflowRuntime,
  ): Promise<StageResult | null> {
    // 工具已失败/需人工/已被门禁拦 → 不再跑 post hooks（避免对失败产物做 lint/覆盖率门禁）。
    if (result.status !== 'SUCCESS') return null;
    if (this.hookRuntime === undefined || !cfg.postHooks || cfg.postHooks.length === 0) {
      return null;
    }
    const artifacts = result.artifacts.map((a) => a.uri);
    const res = await this.hookRuntime.runHooks('post', stageId, {
      artifacts,
      hookIds: cfg.postHooks,
    });
    if (!res.ok) {
      return {
        ...result,
        status: 'GATE_BLOCKED',
        failure: { code: 'HOOK_POST_BLOCKED', reason: res.violations.join('; '), retryable: true },
      };
    }
    const findings = res.findings ?? [];
    if (findings.length > 0) {
      if (this.resolveHookGateMode(cfg) === 'audit-only') {
        await this.emit(runtime, 'gate', stageId, 'flagged', {
          decidedBy: 'team-check',
          gateMode: 'audit-only',
          findings,
        });
        return null;
      }
      return {
        ...result,
        status: 'GATE_BLOCKED',
        failure: { code: 'TEAM_CHECK_BLOCKED', reason: findings.join('; '), retryable: true },
      };
    }
    return null;
  }

  /**
   * ADR-014 D3-3：团队检查项 finding 的采纳档位。多源 gates 取最严
   * （strict > standard > relaxed > audit-only；此处只区分 audit-only 与其余档位，缺省 standard）。
   */
  private resolveHookGateMode(cfg: StageConfig): string {
    const rank: Record<string, number> = { 'audit-only': 0, relaxed: 1, standard: 2, strict: 3 };
    const gates = (cfg as { gates?: Array<{ mode?: string }> }).gates ?? [];
    let mode: string | undefined;
    let best = -1;
    for (const gate of gates) {
      const candidate = gate.mode;
      const candidateRank = candidate !== undefined ? rank[candidate] : undefined;
      if (candidate !== undefined && candidateRank !== undefined && candidateRank > best) {
        best = candidateRank;
        mode = candidate;
      }
    }
    return mode ?? 'standard';
  }

  /** 执行结果落态：FAILED / GATE_BLOCKED / NEEDS_REVIEW(或 humanGate 开启) / SUCCESS。 */
  private async applyResult(
    runtime: WorkflowRuntime,
    stageId: string,
    ctx: StageContext,
    cfg: StageConfig,
    result: StageResult,
  ): Promise<void> {
    const now = this.now();
    const state = this.requireStage(runtime, stageId);

    // 1) 执行失败（与门禁拦截严格分离 QC-05）。
    if (result.status === 'FAILED') {
      const failure = toFailure(result.failure, undefined, 'EXEC_FAILED');
      if (failure.retryable === false) {
        // 不可重试失败 → back-to-spec-pending 挂起提请人工（Spec 修订人拍板），不静默 failed。
        runtime.stages[stageId] = this.machine.backToSpec(state, failure, now);
        await this.emit(runtime, 'back-to-spec', stageId, 'back-to-spec-pending', {
          reason: failure.reason,
        });
        await this.persist(runtime);
        return;
      }
      runtime.stages[stageId] = this.machine.fail(state, failure, now);
      await this.emit(runtime, 'stage-end', stageId, 'failed');
      await this.persist(runtime); // failed 落态快照外置
      await this.recordQuality(runtime, stageId, ctx, cfg, result, 'failed');
      // 小循环自动回流（#2）：可重试失败 + 节点配置 rejectToStepKey + autoRework → 免人工自动打回重跑。
      await this.maybeAutoRework(runtime, stageId, failure, failure.reason ?? '执行失败');
      return;
    }

    // 2) 产物门禁（L1/L2/L3，GateChain 唯一汇聚点）。
    const gateReport =
      result.gateReport ??
      (await this.gateChain.run({
        projectId: runtime.projectId,
        stageId,
        stageConfig: cfg,
        stageContext: ctx,
        artifacts: result.artifacts,
        traceId: ctx.traceId,
      }));
    if (result.status === 'GATE_BLOCKED' || gateReport.decision === 'block') {
      const failure = toFailure(result.failure, gateReport, 'GATE_BLOCKED');
      runtime.stages[stageId] = this.machine.block(state, failure, now);
      await this.emit(runtime, 'gate', stageId, 'blocked', { decidedBy: gateReport.decidedBy });
      await this.emit(runtime, 'stage-end', stageId, 'blocked');
      await this.audit(runtime, {
        action: 'stage-blocked',
        actor: 'system',
        stageId,
        reason: failure.reason,
      });
      await this.recordValidation(runtime, stageId, {
        outcome: 'block',
        violations: collectValidationViolations(result, gateReport),
        decidedBy: gateDecidedBy(result, gateReport),
        ...(result.artifacts[0]?.version !== undefined
          ? { artifactVersion: result.artifacts[0].version }
          : {}),
      });
      await this.persist(runtime); // blocked 落态快照外置
      await this.recordQuality(runtime, stageId, ctx, cfg, result, 'blocked');
      // 小循环自动回流（#2）：门禁阻断可重试 + 节点配置 rejectToStepKey + autoRework → 免人工自动打回重跑。
      await this.maybeAutoRework(runtime, stageId, failure, failure.reason ?? '门禁拦截');
      return;
    }

    // 3) 人工把关：按三档 tier 判定（契约#4 auto/conditional/boundary，WBS 4.3）。
    //    - boundary（默认）→ enabled 即强制人工；conditional → 高危出口才拦；
    //    - auto → 仅工具 NEEDS_REVIEW + 10% 抽检兜底（确定性 traceId 采样）。
    const needsHuman = shouldRequestHumanGate({
      resultStatus: result.status,
      humanGate: cfg.humanGate,
      stageId,
      traceId: ctx.traceId,
    });
    if (needsHuman) {
      // 先记录本轮产物（审查对象），再进入 needs-review（prevStatus 记录在状态机内）。
      // S2：gitRef（develop 等 git 产物阶段的 GitLab 分支引用）随 state 一并落态，
      // 保证 needs-review 人工评审能看到分支卡片；approve 后经状态机 spread 保留。
      // ADR-002 行动12：testCodeIntent（test-strategy 两拍第一拍粗筛意图）与 gitRef 同理
      // 独立落态 —— sidecar 只在 test-strategy SUCCESS 产出上声明该字段，落态仅当 result
      // 携带（result.testCodeIntent !== undefined）才写入，保持 StageState.testCodeIntent
      // optional（缺字段 = none 语义，存量/非 test-strategy 阶段零影响）。
      const stored = await this.storeArtifacts(runtime, stageId, result.artifacts);
      const reviewState: StageState = {
        ...state,
        artifacts: stored,
        ...(result.gitRef !== undefined ? { gitRef: result.gitRef } : {}),
        ...(result.testCodeIntent !== undefined
          ? { testCodeIntent: result.testCodeIntent }
          : {}),
      };
      runtime.stages[stageId] = this.machine.enterNeedsReview(reviewState, now);
      const artifactId = result.artifacts[0]?.artifactId ?? `${runtime.projectId}:${stageId}`;
      await this.hitlOrchestrator.requestHumanGate({
        projectId: runtime.projectId,
        stageId,
        artifactId,
        reviewerRoles: cfg.humanGate?.reviewerRoles ?? [],
        reason: '阶段产物待人工确认',
        timeoutPolicy:
          cfg.humanGate?.timeoutPolicy ?? { after: 86_400, action: 'escalate' },
        blocking: cfg.humanGate?.blocking ?? false,
      });
      await this.emit(runtime, 'human-gate', stageId, 'needs-review', {
        blocking: cfg.humanGate?.blocking ?? false,
      });
      await this.persist(runtime); // needs-review 落态快照外置（含本轮产物引用）
      return;
    }

    // 4) 成功：记录产物（版本以产物库 head 为准）→ done。
    // G-13 no-blind-merge（WBS 4.5）：配置了门禁的阶段（cfg.gates.length > 0）在 promote/merge
    // 落 done 前，门禁结论必须明确且已被审阅（decision 为 pass/flag；block 已在第 2 步拦截）。
    // 门禁缺失（gateReport 缺失）或结论不明（decision 非 pass/flag，如 undefined 异常）
    // → 禁止"不看结果直接合并"，不落 done，改 blocked（failure.code=NO_BLIND_MERGE），
    // 等 retry-stage 重跑出明确门禁结论 / 人工介入。无门禁阶段（cfg.gates.length === 0）不受影响。
    // 语义与 @dlc/orc-gate 导出的 requireReviewedGate 一致（AT-1 叶子边界，此处内联同语义）。
    if (cfg.gates.length > 0 && !requireReviewedGate(gateReport)) {
      const failure: NonNullable<StageState['failure']> = {
        code: 'NO_BLIND_MERGE',
        reason: '门禁结果缺失/未审阅，禁止直接合并（promote/merge 前必须确认门禁结论 pass/flag）',
        retryable: true,
        attempts: 1,
      };
      runtime.stages[stageId] = this.machine.block(state, failure, now);
      await this.emit(runtime, 'gate', stageId, 'blocked', { decidedBy: gateReport?.decidedBy });
      await this.emit(runtime, 'stage-end', stageId, 'blocked');
      await this.audit(runtime, {
        action: 'stage-blocked',
        actor: 'system',
        stageId,
        reason: failure.reason,
      });
      await this.recordValidation(runtime, stageId, {
        outcome: 'block',
        violations: [failure.reason ?? '门禁结果缺失/未审阅，禁止直接合并'],
        decidedBy: gateReport?.decidedBy ?? 'system',
      });
      await this.persist(runtime); // NO_BLIND_MERGE blocked 落态快照外置
      await this.recordQuality(runtime, stageId, ctx, cfg, result, 'blocked');
      return;
    }

    const stored = await this.storeArtifacts(runtime, stageId, result.artifacts);
    // S2：gitRef（develop 等 git 产物阶段的 GitLab 分支引用）随 done 状态一并落态，
    // artifacts=[] + gitRef —— 看板分支引用卡片的数据来源（gitRef 不进产物库）。
    // ADR-002 行动12：testCodeIntent 与 gitRef 同理随 done 一并落态（result 携带才写入，
    // optional；缺字段 = none 语义）。needs-review → approve 路径已由 reviewState 落态并经
    // 状态机 spread 保留，此处覆盖直达 done 的成功路径。
    const withArtifacts: StageState = {
      ...state,
      artifacts: stored,
      ...(result.gitRef !== undefined ? { gitRef: result.gitRef } : {}),
      ...(result.testCodeIntent !== undefined
        ? { testCodeIntent: result.testCodeIntent }
        : {}),
    };
    runtime.stages[stageId] = this.machine.complete(withArtifacts, now);
    await this.emit(runtime, 'stage-end', stageId, 'done', {
      artifactCount: stored.length,
      ...(ctx.agentProfile !== undefined ? { agentProfile: ctx.agentProfile } : {}),
    });
    await this.audit(runtime, { action: 'stage-done', actor: 'system', stageId });
    await this.persist(runtime); // done 落态快照外置
    await this.recordQuality(runtime, stageId, ctx, cfg, result, 'done');
    // 门禁 pass 点（缺口⑤）：decision=pass → pass；decision=flag → flag（标记风险但放行）。
    await this.recordValidation(runtime, stageId, {
      outcome: gateReport.decision === 'flag' ? 'flag' : 'pass',
      violations: collectValidationViolations(result, gateReport),
      decidedBy: gateReport.decidedBy ?? 'gate',
      ...(stored[0]?.version !== undefined ? { artifactVersion: stored[0].version } : {}),
    });
  }

  /** 记录产物引用：以产物库 head + 上轮快照为版本基准，保证版本单调不减（Claim Check；内容写入在集成阶段由边车完成）。 */
  private async storeArtifacts(
    runtime: WorkflowRuntime,
    stageId: string,
    artifacts: ArtifactRef[],
  ): Promise<ArtifactRef[]> {
    const prior = runtime.stages[stageId]?.artifacts ?? [];
    const stored: ArtifactRef[] = [];
    for (const ref of artifacts) {
      let version = ref.version;
      try {
        const head = await this.artifactStore.head(ref);
        if (head.exists && head.version !== undefined && compareVersions(head.version, version) > 0) {
          version = head.version;
        }
      } catch {
        // 产物库不可用（stub 阶段）：采纳工具返回的引用，不阻断主流程。
      }
      // 重执行版本递增：同一 artifactId 已有快照且版本不低于新产物 → 版本 +1（单调不减）。
      const priorRef = prior.find((p) => p.artifactId === ref.artifactId);
      if (priorRef !== undefined && compareVersions(priorRef.version, version) >= 0) {
        version = bumpVersion(priorRef.version);
      }
      stored.push({ ...ref, version });
    }
    return stored;
  }

  /**
   * 组装 StageContext（上游 done 阶段的产物作为 stageInputs）。
   *
   * 缺口⑥（产物类型粒度）：下游阶段「按需附带上游产物」——MVP 用注入的
   * resolveStageInputFilter 纯函数按产物 type 白名单筛选（模板里配死，非运行时勾选，
   * 小循环自动跑无需人工干预）；undefined / 空数组 = 全量附带（向后兼容）。
   * 模板级声明字段（StageConfigOverride 加 requiredUpstreamTypes）留契约解冻后
   * （见文件头注释）。
   */
  private async buildStageContext(runtime: WorkflowRuntime, stageId: string): Promise<StageContext> {
    const stageInputs: ArtifactRef[] = [];
    const upstreamStageIds: string[] = [];
    // ADR-002 行动12：test-strategy 两拍第一拍粗筛的 testCodeIntent 需透传给下游（test-case 等
    // 决定是否走 git 侧车）—— 扫描 dependsOn 上游 stage-state，取**首个**（dependsOn 声明序）
    // done 且 testCodeIntent !== undefined 的上游，其值填入返回 ctx 的 testCodeIntent 字段
    // （camelCase，与 StageContext 契约一致）；上游无/缺失 → 不填（sidecar 回落 env / 默认 none）。
    // 语义对齐 worker 侧 f1863b8（Temporal 路径），此处用 orc-flow 内存引擎的 runtime.stages。
    let upstreamTestCodeIntent: StageState['testCodeIntent'];
    for (const dep of runtime.plan.nodes.get(stageId)?.dependsOn ?? []) {
      upstreamStageIds.push(dep.nodeId);
      const upstream = runtime.stages[dep.nodeId];
      if (upstream?.status === 'done') {
        stageInputs.push(...upstream.artifacts);
        if (upstreamTestCodeIntent === undefined && upstream.testCodeIntent !== undefined) {
          upstreamTestCodeIntent = upstream.testCodeIntent;
        }
      }
    }
    // 缺口⑥：注入的 stageInputFilter 返回非空白名单时，只收集 type ∈ 白名单 的上游产物。
    const whitelist = this.resolveStageInputFilter?.(stageId);
    const inputs =
      whitelist !== undefined && whitelist.length > 0
        ? stageInputs.filter((a) => whitelist.includes(a.type))
        : stageInputs;
    // M-DOC-01：读上游阶段人上传的文档正文（文档驱动 SDLC），供 AI 读上游文档 / 校验查文档。
    const documents: NonNullable<StageContext['documents']> = [];
    let archSchema: ArchitectureSchema | undefined;
    if (this.stageDocumentSource !== undefined) {
      for (const upstreamId of upstreamStageIds) {
        try {
          const docs = await this.stageDocumentSource.listByStage(runtime.projectId, upstreamId);
          documents.push(
            ...docs.map((d) => ({ stageId: d.stageId, title: d.title, content: d.content })),
          );
          // 缺口⑥/#6：从上游架构阶段的文档解析「给 AI 的架构 schema」（ArchitectureSchema JSON），
          // 直通 StageContext.archSchema（替代 sidecar 的 documents JSON 解析 hack）。
          // 插件化 #4：架构阶段按节点 libraryRef/stageId 判定（isArchNode），不再写死字符串。
          if (isArchNode(runtime.plan.nodes.get(upstreamId)) && archSchema === undefined) {
            for (const d of docs) {
              try {
                const parsed = JSON.parse(d.content) as ArchitectureSchema;
                if (typeof parsed?.repo === 'string' && typeof parsed?.branch === 'string') {
                  archSchema = parsed;
                  break;
                }
              } catch {
                // 非 JSON 文档：跳过。
              }
            }
          }
        } catch {
          // 文档源不可用：静默降级为空（旁路，不阻断主流程）。
        }
      }
    }
    // C1：读当前阶段的 schema 定义文件（每阶段各一套给 AI 的结构定义，默认+可覆盖）。
    let stageSchema: StageSchemaDefinition | undefined;
    if (this.stageSchemaSource !== undefined) {
      try {
        stageSchema = await this.stageSchemaSource(stageId);
      } catch {
        // schema 源不可用：静默降级（旁路）。
      }
    }
    // C2：读阶段负责人用户名，填 archSchema.author（commit 作者，邮箱 username@pkfare.com）。
    if (archSchema !== undefined && this.stageOwnerSource !== undefined) {
      try {
        const owner = await this.stageOwnerSource('architecture', runtime.projectId);
        if (owner !== undefined && archSchema.author === undefined) {
          archSchema = { ...archSchema, author: owner };
        }
      } catch {
        // 负责人源不可用：静默降级。
      }
    }
    // D3：当前运行阶段的负责人（stage assignment ownerIds[0]）→ StageContext.author。
    // 身份模型（用户拍板）：commit 作者按**各阶段负责人**（develop → 开发负责人），不再
    // 写死为架构负责人；author 缺省时 commit 作者回退 env DLC_COMMIT_AUTHOR_NAME / 兜底。
    let stageAuthor: string | undefined;
    if (this.stageOwnerSource !== undefined) {
      try {
        const owner = await this.stageOwnerSource(stageId, runtime.projectId);
        if (owner !== undefined) stageAuthor = owner;
      } catch {
        // 负责人源不可用：静默降级（旁路，不阻断主流程）。
      }
    }
    // 段 A：Agent Profile 决议（唯一决策点）——单值链解析出 {profileId, agentId, modelId}，
    // 随 StageContext 下传 sidecar；无源/未命中 → 不设 agentProfile（sidecar 回落 env 默认）。
    let agentProfile: AgentProfileResolution | null = null;
    if (this.agentProfileSource !== undefined) {
      try {
        const chain = await this.agentProfileSource(runtime.projectId, stageId);
        agentProfile = resolveAgentProfile(chain, this.agentProfileCatalog);
      } catch {
        // profile 源不可用：静默降级（旁路，回落 env 默认）。
      }
    }
    return {
      projectId: runtime.projectId,
      // TODO(seams): 模板 stageId 为自由字符串，而 StageContext.stageId 收窄为阶段库
      // 联合类型（'prepare'|'requirement'|...）。P1 用 as 断言；集成阶段需裁决是否放宽 StageContext。
      stageId: stageId as StageContext['stageId'],
      stageInputs: inputs,
      ...(upstreamTestCodeIntent !== undefined ? { testCodeIntent: upstreamTestCodeIntent } : {}),
      ...(documents.length > 0 ? { documents } : {}),
      ...(archSchema !== undefined ? { archSchema } : {}),
      ...(stageSchema !== undefined ? { stageSchema } : {}),
      ...(stageAuthor !== undefined ? { author: stageAuthor } : {}),
      ...(agentProfile !== null ? { agentProfile } : {}),
      traceId: traceIdFor(runtime.workflowId, stageId),
    };
  }

  /** 观测事件（异步旁路，不阻塞主流程）。 */
  private async emit(
    runtime: WorkflowRuntime,
    type: TraceEvent['type'],
    stageId: string | undefined,
    status: string | undefined,
    extra?: Record<string, unknown>,
  ): Promise<void> {
    const event: TraceEvent = {
      traceId: traceIdFor(runtime.workflowId, stageId),
      spanId: `${runtime.workflowId}:${stageId ?? ''}:${this.now()}`,
      type,
      stageId,
      projectId: runtime.projectId,
      status,
      channel: 'orchestration',
      timestamp: this.now(),
      ...(extra as Partial<TraceEvent>),
    };
    await this.observability.emit(event);
    // 阶段落态（stage-end / human-gate）后冲刷观测缓冲：事件及时落盘 + OTLP 上报。
    // fire-and-forget 旁路，失败不阻断主流程（与 emit 同风格）。
    if (type === 'stage-end' || type === 'human-gate') {
      void this.observability.flush().catch(() => {});
    }
  }

  /**
   * 审计旁路（append-only）：关键动作 append 一条审计记录（actor/action/decision/reason/
   * requestId/timestamp），与观测 emit() 同风格——**审计故障响亮记日志但不抛**，不阻断主流程；
   * 缺省无仓储 = no-op（向后兼容）。timestamp 用引擎时钟 this.now()（跨实例对齐确定性测试）。
   * projectId 自动取 runtime，调用方只需提供其余字段。
   */
  private async audit(
    runtime: WorkflowRuntime,
    input: Omit<AuditRecord, 'projectId' | 'timestamp'>,
  ): Promise<void> {
    if (this.auditRepository === undefined) return;
    try {
      await this.auditRepository.append({
        projectId: runtime.projectId,
        timestamp: this.now(),
        ...input,
      });
    } catch (err) {
      // 审计旁路：故障响亮记日志，不阻断状态转移主流程（与 emit() 同风格）。
      console.error(
        `[audit] 审计写入失败（action=${input.action} project=${runtime.projectId}）: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * 校验历史旁路（append-only，缺口⑤）：校验点（门禁 block/pass/flag、transitionStage
   * post hook 自检）append 一条 ValidationRecord。与 audit()/emit() 同风格——**校验历史
   * 故障响亮记日志但不抛**，不阻断主流程；缺省无仓储 = no-op（向后兼容）。
   * id 为进程内单调递增（vh-<seq>，同阶段同次校验多次记录不冲突）；timestamp 用引擎
   * 时钟 this.now()（跨实例对齐确定性测试）。projectId/traceId 自动取 runtime。
   */
  private async recordValidation(
    runtime: WorkflowRuntime,
    stageId: string,
    input: {
      outcome: ValidationRecord['outcome'];
      violations: string[];
      decidedBy: string;
      artifactVersion?: string;
    },
  ): Promise<void> {
    if (this.validationHistory === undefined) return;
    const now = this.now();
    this.validationSeq += 1;
    const record: ValidationRecord = {
      id: `vh-${String(this.validationSeq).padStart(6, '0')}`,
      projectId: runtime.projectId,
      stageId,
      traceId: traceIdFor(runtime.workflowId, stageId),
      outcome: input.outcome,
      violations: [...input.violations],
      decidedBy: input.decidedBy,
      timestamp: now,
      ...(input.artifactVersion !== undefined ? { artifactVersion: input.artifactVersion } : {}),
    };
    try {
      await this.validationHistory.append(record);
    } catch (err) {
      // 校验历史旁路：故障响亮记日志，不阻断状态转移主流程（与 audit()/emit() 同风格）。
      console.error(
        `[validation-history] 校验历史写入失败（stage=${stageId} outcome=${input.outcome} project=${runtime.projectId}）: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * 质量档案旁路（append-only，M-QA-01 WBS 4.4 学习闭环输入）：阶段终态
   * （done/blocked/failed）记录一次产物质量（BHS + 成败记录）。与 audit()/emit() 同风格——
   * **质量档案故障响亮记日志但不抛**，不阻断主流程；缺省无仓储 = no-op（向后兼容）。
   * BHS 用内联简化计算（computeQualityBhs，与 @dlc/quality-archive 导出语义一致；
   * orc-flow 不 import quality-archive 实现——AT-1 叶子边界）。
   */
  private async recordQuality(
    runtime: WorkflowRuntime,
    stageId: string,
    ctx: StageContext,
    _cfg: StageConfig,
    result: StageResult,
    outcome: ArtifactQualityEntry['outcome'],
  ): Promise<void> {
    if (this.qualityArchive === undefined) return;
    const artifacts =
      result.artifacts.length > 0
        ? result.artifacts
        : [{ artifactId: `${runtime.projectId}:${stageId}` }];
    const failureCode =
      result.failure?.code ??
      (outcome === 'blocked' ? 'GATE_BLOCKED' : outcome === 'failed' ? 'EXEC_FAILED' : undefined);
    try {
      for (const a of artifacts) {
        await this.qualityArchive.recordArtifactQuality({
          projectId: runtime.projectId,
          stageId,
          artifactId: a.artifactId,
          traceId: ctx.traceId,
          outcome,
          bhsScore: computeQualityBhs(result.metrics.retries, result.metrics.tokens),
          failureCode,
          reason: result.failure?.reason,
          tokens: result.metrics.tokens,
          retries: result.metrics.retries,
          timestamp: this.now(),
        });
      }
    } catch (err) {
      // 质量档案旁路：故障响亮记日志，不阻断状态转移主流程（与 audit()/emit() 同风格）。
      console.error(
        `[quality-archive] 质量档案写入失败（stage=${stageId} outcome=${outcome} project=${runtime.projectId}）: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * 状态快照外置投影：每次状态变更后调用，把最新 PipelineJson（regeneratePipeline 纯函数
   * 由 stages 单真相生成）写入注入的 PipelineStateStore。
   * - 缺省无 store = no-op（向后兼容，现有行为零变化）；
   * - **await 语义**：方法返回前快照已落库，控制面读到的一定是方法返回后的状态；
   *   与 emit() 同风格（旁路但同步等待），store 故障向上传播（接线错误应响亮暴露，
   *   而非静默丢快照）。若需完全脱离关键路径可改 fire-and-forget（见 REPORT.md）。
   * - 是**读模型投影**，不是执行源：断点续跑仍由 Temporal durable execution 兜底。
   */
  private async persist(runtime: WorkflowRuntime): Promise<void> {
    if (this.pipelineStateStore === undefined) return;
    const snapshot = regeneratePipeline(runtime.projectId, runtime.templateRef, runtime.stages);
    await this.pipelineStateStore.save(runtime.projectId, snapshot);
  }
}

/** 生成 32 位十六进制 traceId（确定性，契约 schema traceId 要求 ^[0-9a-fA-F]{32}$）。 */
function traceIdFor(workflowId: string, stageId: string | undefined): string {
  return createHash('sha256').update(`${workflowId}:${stageId ?? ''}`).digest('hex').slice(0, 32);
}

/**
 * E1：CR 阶段判定 —— stageId 含 'code-review' 或节点类型 libraryRef='code-review'
 * （'code-review' 已正式纳入契约 StageNode.libraryRef 联合）。
 * 用于 CR 打回单独计数（maxCrRejects，独立于回退开发次数 maxRollbacks）。
 */
function isCrStage(node: StageNode | undefined): boolean {
  if (node === undefined) return false;
  return node.libraryRef === 'code-review' || node.stageId.includes('code-review');
}

/**
 * 架构阶段判定（插件化 #4）：archSchema 来源不再写死 `stageId === 'architecture'`，
 * 改为按节点 libraryRef/stageId 判定（与 isCrStage 同款数据驱动），新架构类阶段只需
 * 声明 libraryRef='architecture' 即可成为 archSchema 来源，无需改核心。
 */
function isArchNode(node: StageNode | undefined): boolean {
  if (node === undefined) return false;
  return node.libraryRef === 'architecture' || node.stageId.includes('architecture');
}

/**
 * G-13 No blind merge 断言（WBS 4.5）：promote/merge 前门禁结论必须明确且已被审阅。
 * - report 存在且 decision 为 'pass'（放行）或 'flag'（标记风险但放行）→ true，可落 done；
 * - report 缺失或 decision 非 pass/flag（未经门禁 / 结论不明如 undefined 等异常）→ false，禁止盲合并。
 * block 结论已由 applyResult 第 2 步（GATE_BLOCKED）提前拦截，此处只放行 pass/flag。
 * 与 @dlc/orc-gate 导出的 requireReviewedGate 同语义；orc-flow 受 AT-1 约束
 * （只 import @dlc/contracts + @dlc/contracts-internal），故在此内联同语义实现。
 */
function requireReviewedGate(report: GateReport | undefined): boolean {
  return report !== undefined && (report.decision === 'pass' || report.decision === 'flag');
}

/**
 * 校验违规明细（缺口⑤）：门禁/hook 校验结论的 violations 收集——
 * - hook/执行阻断（result.failure.reason 已把 violations join('; ')）→ 单条摘要；
 * - 门禁报告（L1 errors / L2 violations / L3 风险标记）→ 逐条展开；
 * - 无违规（pass）→ 空数组。
 */
function collectValidationViolations(
  result: StageResult,
  gateReport: GateReport | undefined,
): string[] {
  if (result.failure?.reason !== undefined && result.failure.reason.trim() !== '') {
    return [result.failure.reason];
  }
  if (gateReport !== undefined) {
    const violations: string[] = [];
    if (gateReport.l1?.errors !== undefined && gateReport.l1.errors.length > 0) {
      violations.push(...gateReport.l1.errors);
    }
    if (gateReport.l2?.violations !== undefined && gateReport.l2.violations.length > 0) {
      violations.push(...gateReport.l2.violations);
    }
    if (gateReport.l3?.flagged === true) {
      violations.push(
        `L3 风险标记（score=${gateReport.l3.score ?? '-'} risk=${gateReport.l3.risk ?? '-'}）`,
      );
    }
    return violations;
  }
  return [];
}

/** 校验裁决者（缺口⑤）：hook 阻断 → 'hook'；门禁 → gateReport.decidedBy；未知 → 'gate'。 */
function gateDecidedBy(result: StageResult, gateReport: GateReport | undefined): string {
  if (
    result.failure?.code === 'HOOK_PRE_BLOCKED' ||
    result.failure?.code === 'HOOK_POST_BLOCKED'
  ) {
    return 'hook';
  }
  return gateReport?.decidedBy ?? 'gate';
}

/** 组装 StageState.failure（FAILED/GATE_BLOCKED/执行失败统一入口）。 */
function toFailure(
  failure: Failure | undefined,
  gateReport: GateReport | undefined,
  fallbackCode: string,
): NonNullable<StageState['failure']> {
  if (failure !== undefined) {
    return {
      code: failure.code,
      reason: failure.reason,
      retryable: failure.retryable,
      attempts: 1,
    };
  }
  if (gateReport !== undefined && gateReport.decision === 'block') {
    return {
      code: 'GATE_BLOCKED',
      reason: `门禁拦截（${gateReport.decidedBy}）`,
      retryable: true,
      attempts: 1,
    };
  }
  return { code: fallbackCode, reason: fallbackCode, retryable: false, attempts: 1 };
}

/**
 * 简化 BHS（Rb=retries, T=tokens）—— 与 @dlc/quality-archive 导出的 computeQualityBhs
 * 语义一致（tokenBaseline=0、tokensPerUnit=1000）：
 *   BHS = clamp(100 - retries×20 - max(0, ceil(tokens/1000))×2, 0, 100)
 * 完整公式（Rf 语义回退 / Rh 幻觉回退 / S 冗余步数）需事件流，集成阶段对齐
 * observability/computeBhsFromEvents。orc-flow 不 import quality-archive 实现
 * （AT-1 叶子边界），故在此内联简化计算（调用方 quality-archive 有同语义导出，可复核）。
 */
function computeQualityBhs(retries: number, tokens: number): number {
  const retryPenalty = retries * 20;
  const tokenPenalty = Math.max(0, Math.ceil(tokens / 1000)) * 2;
  return Math.max(0, Math.min(100, 100 - retryPenalty - tokenPenalty));
}
