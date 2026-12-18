/**
 * 单测用内存 mock —— 实现 @dlc/contracts-internal 的 6 个服务接口（依赖注入）。
 * 不 import 任何其他 orc-* 包，不起真实服务（DEVELOPMENT.md §6）。
 */
import type {
  ArtifactHeadResult,
  ArtifactPutInput,
  ArtifactStore,
  ConfigService,
  DriftCheckInput,
  DriftCheckResult,
  GateChain,
  GateChainInput,
  HITLOrchestrator,
  HookRuntime,
  HumanGateRequest,
  MergeAndLockInput,
  Observability,
  ProjectTemplateSnapshot,
  PublishResult,
  ResolveStageConfigInput,
  StageDocumentLike,
  StageDocumentSource,
  ToolExecutor,
  ToolHealth,
  TraceSummary,
  ValidationResult,
} from '@dlc/contracts-internal';
import type {
  ArtifactRef,
  FlowTemplate,
  GateReport,
  StageConfig,
  StageContext,
  StageResult,
  TraceEvent,
} from '@dlc/contracts';
import { FlowEngineImpl } from '../src/flow-engine.js';
import { DEFAULT_TEMPLATE } from '../src/default-template.js';
import type { PipelineStateStore } from '../src/pipeline-state-store.js';
import type { AuditRepository } from '../src/audit-repository.js';
import {
  InMemoryValidationHistory,
  type ValidationHistory,
} from '../src/validation-history.js';

/** 可手动放行/拒绝的 Promise（用于把某阶段「挂起」在 in-progress，测 applyPause）。 */
class Deferred<T> {
  promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (reason: unknown) => void;

  constructor() {
    this.promise = new Promise<T>((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
  }
}

/** 工具结果深拷贝（防止引擎/状态机共享同一对象实例）。 */
function cloneResult(result: StageResult): StageResult {
  return {
    status: result.status,
    artifacts: result.artifacts.map((a) => ({ ...a, metaHeader: { ...a.metaHeader } })),
    gateReport: result.gateReport === undefined ? undefined : { ...result.gateReport },
    failure: result.failure === undefined ? undefined : { ...result.failure },
    metrics: { ...result.metrics },
  };
}

const TYPE_BY_LIBRARY: Record<string, ArtifactRef['type']> = {
  prepare: 'req-doc',
  requirement: 'req-doc',
  architecture: 'arch-doc',
  'test-strategy': 'test-strategy',
  'test-case': 'test-case',
  develop: 'code',
  test: 'doc',
  document: 'doc',
};

/** 默认 SUCCESS 结果：单产物，artifactId 稳定（版本独立递增），version=v1。 */
export function successResult(stageId: string, opts?: { version?: string }): StageResult {
  const version = opts?.version ?? 'v1';
  const type = TYPE_BY_LIBRARY[stageId] ?? 'doc';
  const artifact: ArtifactRef = {
    artifactId: `${stageId}:primary`,
    type,
    stage: stageId,
    version,
    uri: `mock://artifacts/${stageId}/${version}`,
    checksum: `sha256:mock-${stageId}-${version}`,
    metaHeader: {
      type,
      stage: stageId,
      generated_at: '2026-01-01T00:00:00.000Z',
      contractVersion: 'v1',
      based_on: {},
    },
  };
  return {
    status: 'SUCCESS',
    artifacts: [artifact],
    metrics: { tokens: 100, durationMs: 10, retries: 0 },
  };
}

export function failedResult(stageId: string, code = 'EXEC_FAILED', reason = '执行异常'): StageResult {
  return {
    status: 'FAILED',
    artifacts: [],
    failure: { code, reason, retryable: true },
    metrics: { tokens: 50, durationMs: 5, retries: 0 },
  };
}

/** 默认 GATE_BLOCKED 结果：门禁/产物校验拦截（cr verdict=reject / test failed>0 的映射之一）。 */
export function blockedResult(
  stageId: string,
  code = 'GATE_BLOCKED',
  reason = '门禁拦截',
): StageResult {
  return {
    status: 'GATE_BLOCKED',
    artifacts: [],
    failure: { code, reason, retryable: true },
    metrics: { tokens: 50, durationMs: 5, retries: 0 },
  };
}

export function needsReviewResult(stageId: string): StageResult {
  return { ...successResult(stageId), status: 'NEEDS_REVIEW' };
}

// ---------------------------------------------------------------------------
// M-ORC-02 GateChain（内存假实现）
// ---------------------------------------------------------------------------

export class MemoryGateChain implements GateChain {
  /** `${projectId}:${stageId}` → decision（缺省 pass）。 */
  decisions = new Map<string, GateReport['decision']>();
  runs: GateChainInput[] = [];
  driftResult: DriftCheckResult = { stale: false, staleKeys: [] };

  async run(input: GateChainInput): Promise<GateReport> {
    this.runs.push(input);
    const decision = this.decisions.get(`${input.projectId}:${input.stageId}`) ?? 'pass';
    return { decision, decidedBy: decision === 'pass' ? 'l1' : 'l2' };
  }

  async driftCheck(_input: DriftCheckInput): Promise<DriftCheckResult> {
    return this.driftResult;
  }
}

// ---------------------------------------------------------------------------
// M-ORC-03 HITLOrchestrator（内存假实现）
// ---------------------------------------------------------------------------

export class MemoryHITL implements HITLOrchestrator {
  requests: HumanGateRequest[] = [];

  async requestHumanGate(req: HumanGateRequest): Promise<void> {
    this.requests.push(req);
  }
}

// ---------------------------------------------------------------------------
// M-ORC-04 ArtifactStore（内存假实现）
// ---------------------------------------------------------------------------

export class MemoryArtifactStore implements ArtifactStore {
  headCalls: ArtifactRef[] = [];
  putCalls: ArtifactPutInput[] = [];
  defaultHead: ArtifactHeadResult = { exists: true, version: 'v1' };

  async put(input: ArtifactPutInput): Promise<ArtifactRef> {
    this.putCalls.push(input);
    return input.ref;
  }

  async resolve(ref: ArtifactRef): Promise<{ content: string; checksum: string }> {
    return { content: '', checksum: ref.checksum };
  }

  async head(ref: ArtifactRef): Promise<ArtifactHeadResult> {
    this.headCalls.push(ref);
    return this.defaultHead;
  }

  async delete(_ref: ArtifactRef): Promise<void> {}
}

// ---------------------------------------------------------------------------
// M-ORC-05 ConfigService（内存假实现）
// ---------------------------------------------------------------------------

export class MemoryConfigService implements ConfigService {
  /** `${id}@${version}` → FlowTemplate。 */
  templates = new Map<string, FlowTemplate>();
  /** `${id}@${version}` → 校验结果（缺省 valid）。 */
  validationResults = new Map<string, ValidationResult>();
  validateCalls: FlowTemplate[] = [];
  mergeCalls: MergeAndLockInput[] = [];

  async validate(template: FlowTemplate): Promise<ValidationResult> {
    this.validateCalls.push(template);
    return (
      this.validationResults.get(`${template.id}@${template.version}`) ?? {
        valid: true,
        errors: [],
      }
    );
  }

  async mergeAndLock(input: MergeAndLockInput): Promise<ProjectTemplateSnapshot> {
    this.mergeCalls.push(input);
    const template =
      this.templates.get(`${input.templateRef.id}@${input.templateRef.version}`) ??
      DEFAULT_TEMPLATE;
    const stageConfigs: Record<string, StageConfig> = {};
    for (const node of template.nodes) {
      stageConfigs[node.stageId] = {
        templateRef: input.templateRef,
        promptRef: node.config?.promptRef,
        gates: node.config?.gates !== undefined ? [node.config.gates] : [],
        humanGate: node.config?.humanGate,
        prevHooks: node.config?.prevHooks,
        postHooks: node.config?.postHooks,
      };
    }
    return {
      projectId: input.projectId,
      templateRef: input.templateRef,
      nodes: template.nodes,
      stageConfigs,
    };
  }

  async publish(template: FlowTemplate): Promise<PublishResult> {
    return { ok: true, version: template.version };
  }

  async resolveStageConfig(input: ResolveStageConfigInput): Promise<StageConfig> {
    return (
      input.snapshot.stageConfigs[input.stageId] ?? {
        templateRef: input.snapshot.templateRef,
        gates: [],
      }
    );
  }
}

// ---------------------------------------------------------------------------
// M-TOOL-01 ToolExecutor（内存假实现，支持挂起/队列）
// ---------------------------------------------------------------------------

export class MemoryToolExecutor implements ToolExecutor {
  /** stageId → 固定结果（每次返回深拷贝）。 */
  results = new Map<string, StageResult>();
  /** stageId → 队列（优先消费，测打回循环时切换结果）。 */
  queues = new Map<string, StageResult[]>();
  calls: Array<{ ctx: StageContext; cfg: StageConfig }> = [];
  healthResult: ToolHealth = { ok: true, version: 'mock' };
  private readonly parked = new Map<string, Deferred<StageResult>>();

  async executeStage(ctx: StageContext, cfg: StageConfig): Promise<StageResult> {
    this.calls.push({ ctx, cfg });
    const gate = this.parked.get(ctx.stageId);
    if (gate !== undefined) return gate.promise;
    const queue = this.queues.get(ctx.stageId);
    if (queue !== undefined && queue.length > 0) {
      const next = queue.shift();
      if (next !== undefined) return cloneResult(next);
    }
    return cloneResult(this.results.get(ctx.stageId) ?? successResult(ctx.stageId));
  }

  /** 挂起某阶段：executeStage 返回 pending Promise，直到 release()。 */
  park(stageId: string): void {
    this.parked.set(stageId, new Deferred<StageResult>());
  }

  /** 放行挂起阶段。 */
  release(stageId: string, result: StageResult): void {
    const gate = this.parked.get(stageId);
    if (gate !== undefined) {
      gate.resolve(cloneResult(result));
      this.parked.delete(stageId);
    }
  }

  async health(): Promise<ToolHealth> {
    return this.healthResult;
  }
}

// ---------------------------------------------------------------------------
// M-XCUT-01 Observability（内存假实现）
// ---------------------------------------------------------------------------

export class MemoryObservability implements Observability {
  events: TraceEvent[] = [];

  async emit(event: TraceEvent): Promise<void> {
    this.events.push(event);
  }

  async emitBatch(events: TraceEvent[]): Promise<void> {
    this.events.push(...events);
  }

  async summarize(_traceId: string): Promise<TraceSummary> {
    return { eventCounts: { stage: 0, gate: 0, humanGate: 0, toolCall: 0 } };
  }

  async flush(): Promise<void> {}
}

// ---------------------------------------------------------------------------
// M-HOOK-01 HookRuntime（内存假实现）
// ---------------------------------------------------------------------------

export class MemoryHookRuntime implements HookRuntime {
  /** `${phase}:${stageId}` → 结果（缺省 ok=true 空 violations）。 */
  results = new Map<string, { ok: boolean; violations: string[]; findings?: string[] }>();
  calls: Array<{ phase: 'pre' | 'post'; stageId: string; input: { artifacts: string[]; source?: string } }> = [];

  async runHooks(
    phase: 'pre' | 'post',
    stageId: string,
    input: { artifacts: string[]; source?: string },
  ): Promise<{ ok: boolean; violations: string[]; findings?: string[] }> {
    this.calls.push({ phase, stageId, input });
    return this.results.get(`${phase}:${stageId}`) ?? { ok: true, violations: [] };
  }
}

// ---------------------------------------------------------------------------
// M-DOC-01 StageDocumentSource（内存假实现，B2 前置校验测上游文档用）
// ---------------------------------------------------------------------------

export class MemoryStageDocumentSource implements StageDocumentSource {
  /** `${stageId}` → 文档列表（缺省空）。 */
  documents = new Map<string, StageDocumentLike[]>();

  async listByStage(_requirementId: string, stageId: string): Promise<StageDocumentLike[]> {
    return this.documents.get(stageId) ?? [];
  }
}

// ---------------------------------------------------------------------------
// Harness：把 6 个 mock 接进 FlowEngineImpl
// ---------------------------------------------------------------------------

export interface Harness {
  engine: FlowEngineImpl;
  gate: MemoryGateChain;
  hitl: MemoryHITL;
  store: MemoryArtifactStore;
  config: MemoryConfigService;
  tool: MemoryToolExecutor;
  obs: MemoryObservability;
  hooks: MemoryHookRuntime;
  /** 阶段文档源（M-DOC-01）：B2 前置校验 / M-DOC-01 文档驱动测试可注入文档。 */
  docs: MemoryStageDocumentSource;
  /** 校验历史（缺口⑤）：缺省注入 InMemoryValidationHistory（测试可读记录断言）。 */
  validationHistory: ValidationHistory;
  /** 确定性时钟（每调用 +1 秒，保证 spanId/timestamp 不冲突）。 */
  clock: () => string;
}

export function createHarness(opts?: {
  namespace?: string;
  resolveTemplate?: (projectId: string) => Promise<FlowTemplate>;
  /** 单阶段回退次数上限（默认 3，测防死循环阈值用）。 */
  maxRollbacks?: number;
  /** CR 打回次数上限（E1，默认 3，独立于 maxRollbacks；测 CR 单独打回阈值用）。 */
  maxCrRejects?: number;
  /** 小循环自动回流（#2）：true 时 CR/测试失败免人工自动打回 dev 重跑（默认 false 向后兼容）。 */
  autoRework?: boolean;
  /** E2：按阶段（模板）解析回退/打回上限（覆盖全局默认；undefined = 走全局）。 */
  resolveReworkLimits?: (stageId: string) => { maxRollbacks?: number; maxCrRejects?: number } | undefined;
  /** 可选：注入状态快照存储（读模型外置验证用）。 */
  pipelineStateStore?: PipelineStateStore;
  /** 可选：注入审计日志仓储（审计链落库验证用）。 */
  auditRepository?: AuditRepository;
  /** 可选：注入校验历史仓储（缺口⑤；缺省注入 InMemoryValidationHistory）。 */
  validationHistory?: ValidationHistory;
  /** 可选：注入阶段 hook 执行器（M-HOOK-01；缺省注入 MemoryHookRuntime）。 */
  hookRuntime?: HookRuntime;
  /** 门控调度开关（阶段 2）：true 时 manual 阶段不自动 advance，等 transitionStage。 */
  gateManualStages?: boolean;
  /** 可选：缺口⑥ 注入的产物类型筛选器（下游按需附带上游产物，按 type 白名单）。 */
  resolveStageInputFilter?: (stageId: string) => string[] | undefined;
  /** 可选：注入阶段文档源（M-DOC-01；缺省注入 MemoryStageDocumentSource 空文档）。 */
  stageDocumentSource?: StageDocumentSource;
  /** 可选：ADR-014 D3-1 promptRef 解析器（promptRef → promptPack）。 */
  resolvePromptPack?: (promptRef: string, stageId: string) => Promise<NonNullable<StageContext['promptPack']>>;
  /** 可选：ADR-015 P1 token 预算（内存引擎阶段级结算）。 */
  tokenBudget?: number;
}): Harness {
  const gate = new MemoryGateChain();
  const hitl = new MemoryHITL();
  const store = new MemoryArtifactStore();
  const config = new MemoryConfigService();
  const tool = new MemoryToolExecutor();
  const obs = new MemoryObservability();
  const hooks = opts?.hookRuntime ?? new MemoryHookRuntime();
  const validationHistory = opts?.validationHistory ?? new InMemoryValidationHistory();
  const docs = opts?.stageDocumentSource ?? new MemoryStageDocumentSource();
  let tick = 0;
  const clock = () => {
    const s = String(tick++ % 60).padStart(2, '0');
    return `2026-01-01T00:00:${s}.000Z`;
  };
  const engine = new FlowEngineImpl({
    namespace: opts?.namespace,
    resolveTemplate: opts?.resolveTemplate,
    maxRollbacks: opts?.maxRollbacks,
    maxCrRejects: opts?.maxCrRejects,
    autoRework: opts?.autoRework,
    resolveReworkLimits: opts?.resolveReworkLimits,
    pipelineStateStore: opts?.pipelineStateStore,
    auditRepository: opts?.auditRepository,
    validationHistory,
    hookRuntime: hooks,
    gateManualStages: opts?.gateManualStages,
    resolveStageInputFilter: opts?.resolveStageInputFilter,
    stageDocumentSource: docs,
    ...(opts?.resolvePromptPack !== undefined ? { resolvePromptPack: opts.resolvePromptPack } : {}),
    ...(opts?.tokenBudget !== undefined ? { tokenBudget: opts.tokenBudget } : {}),
    gateChain: gate,
    hitlOrchestrator: hitl,
    artifactStore: store,
    configService: config,
    toolExecutor: tool,
    observability: obs,
    now: clock,
  });
  return { engine, gate, hitl, store, config, tool, obs, hooks, validationHistory, clock, docs };
}

/** 轮询等待条件成立（测试用，带超时）。 */
export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2000,
  label = 'condition',
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor 超时: ${label}`);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}
