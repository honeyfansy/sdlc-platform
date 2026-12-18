/**
 * tests/helpers.ts —— 集成测试共享设施（内存 mock 依赖 + 测试夹具）。
 *
 * mock 原则（DEVELOPMENT.md §6）：不真实调边车/门禁/人工，全部返回确定性结果；
 * 但走**真实 activities.ts 的 executeStageActivity**（含 GateChain/HITL 接线），
 * 仅把 5 个 contracts-internal 接口替换为内存 mock —— 因此同时覆盖 activity 装配逻辑。
 */
import type { WorkflowHandle } from '@temporalio/client';
import type {
  ArtifactStore,
  GateChain,
  GateChainInput,
  HITLOrchestrator,
  HumanGateRequest,
  Observability,
  ToolExecutor,
  ToolHealth,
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
import type { ActivityDeps } from '../src/activities.js';
import { getPipelineQuery, getResumeCheckpointQuery, type ResumeCheckpoint, type sdlcPipelineWorkflow } from '../src/workflows.js';
import type { PipelineJson } from '@dlc/contracts';

export const TASK_QUEUE = 'test-queue';

// ---------------------------------------------------------------------------
// 确定性 StageResult 工厂
// ---------------------------------------------------------------------------

export const MOCK_SUCCESS: StageResult = {
  status: 'SUCCESS',
  artifacts: [],
  metrics: { tokens: 0, durationMs: 0, retries: 0 },
};

export function successResult(overrides: Partial<StageResult> = {}): StageResult {
  return { ...MOCK_SUCCESS, ...overrides };
}

export function gateBlockedResult(reason = '门禁拦截（mock）'): StageResult {
  return {
    status: 'GATE_BLOCKED',
    artifacts: [],
    gateReport: { decision: 'block', decidedBy: 'l2' },
    failure: { code: 'GATE_BLOCKED', reason, retryable: true },
    metrics: { tokens: 0, durationMs: 0, retries: 0 },
  };
}

export function needsReviewResult(): StageResult {
  return {
    status: 'NEEDS_REVIEW',
    artifacts: [],
    metrics: { tokens: 0, durationMs: 0, retries: 0 },
  };
}

// ---------------------------------------------------------------------------
// contracts-internal 接口的内存 mock
// ---------------------------------------------------------------------------

export class MockToolExecutor implements ToolExecutor {
  /** stageId → 固定 StageResult（缺省 SUCCESS）。 */
  results: Record<string, StageResult> = {};
  /** stageId → 按调用顺序消费的结果队列（FIFO，shift 取用；缺省回退 results / SUCCESS）。
   *  小循环自动回流测试用：同一阶段多次执行返回不同结果（如首次 FAILED、二次 SUCCESS）。 */
  resultsQueue: Record<string, StageResult[]> = {};
  /** 记录每次执行（ctx.stageId + 调用的 cfg.humanGate），供断言「不自动重试」等。 */
  calls: Array<{ stageId: string; ctx: StageContext; cfg: StageConfig }> = [];
  /** 可选执行延迟（ms）——测试 pause 竞态用。 */
  delayMs = 0;
  /**
   * ADR-016 接管测试：按执行体代数决定是否抛错。
   * 返回 Error 即本代执行体「死亡」（模拟容器被 kill / worker OOM）；返回 undefined 正常产出。
   * 用 epoch 而不是调用次数，才能表达「第 0 代必死、第 1 代正常」这种接管语义。
   */
  failWhen?: (ctx: StageContext) => Error | undefined;

  async executeStage(ctx: StageContext, cfg: StageConfig): Promise<StageResult> {
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    this.calls.push({ stageId: ctx.stageId, ctx, cfg });
    const injected = this.failWhen?.(ctx);
    if (injected !== undefined) throw injected;
    const queue = this.resultsQueue[ctx.stageId];
    if (queue !== undefined && queue.length > 0) {
      const queued = queue.shift();
      if (queued !== undefined) return queued;
    }
    return this.results[ctx.stageId] ?? MOCK_SUCCESS;
  }

  async health(): Promise<ToolHealth> {
    return { ok: true, modelTemplate: 'mock' };
  }
}

export class MockGateChain implements GateChain {
  /** stageId → GateReport（缺省 pass）。 */
  reports: Record<string, GateReport> = {};
  calls: string[] = [];

  async run(input: GateChainInput): Promise<GateReport> {
    this.calls.push(input.stageId);
    return this.reports[input.stageId] ?? { decision: 'pass', decidedBy: 'l1' };
  }

  async driftCheck(): Promise<{ stale: boolean; staleKeys: string[] }> {
    return { stale: false, staleKeys: [] };
  }
}

export class MockHITLOrchestrator implements HITLOrchestrator {
  requests: HumanGateRequest[] = [];

  async requestHumanGate(req: HumanGateRequest): Promise<void> {
    this.requests.push(req);
  }
}

export class MockArtifactStore implements ArtifactStore {
  async put(input: { ref: ArtifactRef; content: string | Uint8Array }): Promise<ArtifactRef> {
    return input.ref;
  }
  async resolve(_ref: ArtifactRef): Promise<{ content: string; checksum: string }> {
    return { content: '', checksum: '' };
  }
  async head(_ref: ArtifactRef): Promise<{ exists: boolean; checksum?: string; version?: string }> {
    return { exists: false };
  }
  async delete(_ref: ArtifactRef): Promise<void> {}
}

export class MockObservability implements Observability {
  events: TraceEvent[] = [];

  async emit(event: TraceEvent): Promise<void> {
    this.events.push(event);
  }
  async emitBatch(events: TraceEvent[]): Promise<void> {
    this.events.push(...events);
  }
  async summarize(): Promise<{ eventCounts: { stage: number; gate: number; humanGate: number; toolCall: number } }> {
    return { eventCounts: { stage: 0, gate: 0, humanGate: 0, toolCall: 0 } };
  }
  async flush(): Promise<void> {}
}

export interface MockDeps {
  deps: ActivityDeps;
  tool: MockToolExecutor;
  gate: MockGateChain;
  hitl: MockHITLOrchestrator;
  artifactStore: MockArtifactStore;
  observability: MockObservability;
}

/** 组装可注入 activities 的内存 mock 依赖集。 */
export function makeMockDeps(): MockDeps {
  const tool = new MockToolExecutor();
  const gate = new MockGateChain();
  const hitl = new MockHITLOrchestrator();
  const artifactStore = new MockArtifactStore();
  const observability = new MockObservability();
  return {
    deps: { toolExecutor: tool, gateChain: gate, hitlOrchestrator: hitl, artifactStore, observability },
    tool,
    gate,
    hitl,
    artifactStore,
    observability,
  };
}

// ---------------------------------------------------------------------------
// 模板 / 快照夹具
// ---------------------------------------------------------------------------

/** 单阶段模板（无依赖）：机器阶段，SUCCESS。 */
export function singleStageTemplate(overrides: { humanGate?: boolean } = {}): FlowTemplate {
  return {
    id: 'test/single',
    version: 'v1',
    name: '单阶段',
    scope: 'project',
    status: 'active',
    nodes: [
      {
        stageId: 'prepare',
        libraryRef: 'prepare',
        dependsOn: [],
        optional: false,
        mode: 'ai',
        config: overrides.humanGate === true ? { humanGate: { enabled: true } } : undefined,
      },
    ],
  };
}

/** 双阶段链：prepare → build（prepare 可开 humanGate；build 为机器阶段）。 */
export function twoStageTemplate(overrides: { prepareHumanGate?: boolean } = {}): FlowTemplate {
  return {
    id: 'test/two-stage',
    version: 'v1',
    name: '两阶段链',
    scope: 'project',
    status: 'active',
    nodes: [
      {
        stageId: 'prepare',
        libraryRef: 'prepare',
        dependsOn: [],
        optional: false,
        mode: 'ai',
        config: overrides.prepareHumanGate === true ? { humanGate: { enabled: true } } : undefined,
      },
      {
        stageId: 'build',
        libraryRef: 'develop',
        dependsOn: [{ nodeId: 'prepare', waitFor: 'all' }],
        optional: false,
        mode: 'ai',
      },
    ],
  };
}

/** 门控手动模板（阶段 2）：prepare = manual（gateManualStages 开启时等 transitionStage）→ build = ai。 */
export function manualGateTemplate(): FlowTemplate {
  return {
    id: 'test/manual-gate',
    version: 'v1',
    name: '门控手动链',
    scope: 'project',
    status: 'active',
    nodes: [
      {
        stageId: 'prepare',
        libraryRef: 'prepare',
        dependsOn: [],
        optional: false,
        mode: 'manual',
      },
      {
        stageId: 'build',
        libraryRef: 'develop',
        dependsOn: [{ nodeId: 'prepare', waitFor: 'all' }],
        optional: false,
        mode: 'ai',
      },
    ],
  };
}

/** 回流模板（#2 小循环自动回流）：prepare → build，build 配置 rejectToStepKey='prepare'（失败回退重跑）。 */
export function reworkTemplate(): FlowTemplate {
  return {
    id: 'test/rework',
    version: 'v1',
    name: '回流链',
    scope: 'project',
    status: 'active',
    nodes: [
      {
        stageId: 'prepare',
        libraryRef: 'prepare',
        dependsOn: [],
        optional: false,
        mode: 'ai',
      },
      {
        stageId: 'build',
        libraryRef: 'develop',
        dependsOn: [{ nodeId: 'prepare', waitFor: 'all' }],
        optional: false,
        mode: 'ai',
        rejectToStepKey: 'prepare',
      },
    ],
  };
}

/** CR 回流模板（E1：CR 单独打回上限）：prepare → build → code-review（stageId 含 'code-review'，对齐 orc-flow 默认模板），code-review 配置 rejectToStepKey='prepare'。 */
export function crReworkTemplate(): FlowTemplate {
  return {
    id: 'test/cr-rework',
    version: 'v1',
    name: 'CR 回流链',
    scope: 'project',
    status: 'active',
    nodes: [
      {
        stageId: 'prepare',
        libraryRef: 'prepare',
        dependsOn: [],
        optional: false,
        mode: 'ai',
      },
      {
        stageId: 'build',
        libraryRef: 'develop',
        dependsOn: [{ nodeId: 'prepare', waitFor: 'all' }],
        optional: false,
        mode: 'ai',
      },
      {
        stageId: 'code-review', // stageId 含 'code-review' → isCrStage 判定 true（对齐 orc-flow 默认模板）
        libraryRef: 'code-review',
        dependsOn: [{ nodeId: 'build', waitFor: 'all' }],
        optional: false,
        mode: 'ai',
        rejectToStepKey: 'prepare',
      },
    ],
  };
}

/** CR 人工把关模板（E1 人工裁决路径）：prepare → code-review（humanGate enabled → needs-review）。 */
export function crHumanGateTemplate(): FlowTemplate {
  return {
    id: 'test/cr-gate',
    version: 'v1',
    name: 'CR 人工把关链',
    scope: 'project',
    status: 'active',
    nodes: [
      {
        stageId: 'prepare',
        libraryRef: 'prepare',
        dependsOn: [],
        optional: false,
        mode: 'ai',
      },
      {
        stageId: 'code-review', // stageId 含 'code-review' → isCrStage 判定 true（对齐 orc-flow 默认模板）
        libraryRef: 'code-review',
        dependsOn: [{ nodeId: 'prepare', waitFor: 'all' }],
        optional: false,
        mode: 'ai',
        config: { humanGate: { enabled: true } },
      },
    ],
  };
}

/** 由模板生成测试快照（节点 config.humanGate → stageConfigs.humanGate）。 */
export function snapshotFromTemplate(
  projectId: string,
  template: FlowTemplate,
): import('@dlc/contracts-internal').ProjectTemplateSnapshot {
  const stageConfigs: Record<string, StageConfig> = {};
  for (const node of template.nodes) {
    stageConfigs[node.stageId] = {
      templateRef: { id: template.id, version: template.version },
      gates: [],
      ...(node.config?.promptRef !== undefined ? { promptRef: node.config.promptRef } : {}),
      ...(node.config?.humanGate !== undefined ? { humanGate: node.config.humanGate } : {}),
    };
  }
  return { projectId, templateRef: { id: template.id, version: template.version }, nodes: template.nodes, stageConfigs };
}

/** 模板 → client 输入（PipelineTemplateInput，含 stageConfigs）。 */
export function templateInput(
  template: FlowTemplate,
): import('../src/client.js').PipelineTemplateInput {
  const stageConfigs: Record<string, StageConfig> = {};
  for (const node of template.nodes) {
    stageConfigs[node.stageId] = {
      templateRef: { id: template.id, version: template.version },
      gates: [],
      ...(node.config?.promptRef !== undefined ? { promptRef: node.config.promptRef } : {}),
      ...(node.config?.humanGate !== undefined ? { humanGate: node.config.humanGate } : {}),
    };
  }
  return { id: template.id, version: template.version, nodes: template.nodes, stageConfigs };
}

// ---------------------------------------------------------------------------
// 查询轮询辅助（workflow 达到某状态后返回）
// ---------------------------------------------------------------------------

export async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

/** 轮询 getPipeline Query 直到 predicate 满足（默认 15s 超时），返回最后一次 PipelineJson。 */
export async function waitForPipeline(
  handle: WorkflowHandle<typeof sdlcPipelineWorkflow>,
  predicate: (p: PipelineJson) => boolean,
  timeoutMs = 15_000,
): Promise<PipelineJson> {
  const deadline = Date.now() + timeoutMs;
  let last!: PipelineJson;
  for (;;) {
    last = await handle.query(getPipelineQuery);
    if (predicate(last)) return last;
    if (Date.now() > deadline) {
      throw new Error(`waitForPipeline 超时（${timeoutMs}ms），最后值: ${JSON.stringify(last)}`);
    }
    await sleep(50);
  }
}

/** 轮询 getResumeCheckpoint Query 直到 predicate 满足（默认 15s 超时，G-18）。 */
export async function waitForCheckpoint(
  handle: WorkflowHandle<typeof sdlcPipelineWorkflow>,
  predicate: (c: ResumeCheckpoint) => boolean,
  timeoutMs = 15_000,
): Promise<ResumeCheckpoint> {
  const deadline = Date.now() + timeoutMs;
  let last!: ResumeCheckpoint;
  for (;;) {
    last = await handle.query(getResumeCheckpointQuery);
    if (predicate(last)) return last;
    if (Date.now() > deadline) {
      throw new Error(`waitForCheckpoint 超时（${timeoutMs}ms），最后值: ${JSON.stringify(last)}`);
    }
    await sleep(50);
  }
}
