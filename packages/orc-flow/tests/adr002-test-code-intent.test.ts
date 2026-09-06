/**
 * ADR-002 行动12（orc-flow 内存引擎侧）testCodeIntent 集成测试。
 *
 * 覆盖（与 worker 侧 f1863b8 同语义，见 packages/worker/tests/adr002-test-code-intent.test.ts）：
 *  1. 落态合并（done 直达路径）：test-strategy StageResult 携带 testCodeIntent →
 *     StageState.testCodeIntent 落态（automation 显式落、none 显式落、result 未携带 → state
 *     不写该字段保持 optional）；
 *  2. buildStageContext 透传：下游 test-case 的 ctx.testCodeIntent 取 dependsOn 上游
 *     test-strategy（done 且 testCodeIntent !== undefined）的值（automation / none）；
 *  3. 上游无 intent：test-strategy 未产出 testCodeIntent → 下游 ctx 不填该字段；
 *  4. needs-review → approve 路径不丢意图（落态发生在 reviewState，approve 经状态机
 *     ...state 展开收口 done 后 testCodeIntent 保留，下游 ctx 仍透传）；
 *  5. 多上游「首个（dependsOn 声明序）done 且带意图者」胜出（显式 none 也占位）。
 *
 * mock 说明：不复用 mocks.ts 的 createHarness —— 其 MemoryToolExecutor 的 cloneResult
 * 只拷贝枚举字段（gitRef/testCodeIntent 会被剥掉），且本测试不动既有测试文件；因此本文件
 * 自行组装引擎：复用 mocks.ts 导出的内存 mock（GateChain/HITL/ArtifactStore/Config/
 * Observability/HookRuntime/Docs + InMemoryValidationHistory），仅 ToolExecutor 换成本地
 * 的字段保留版（全量 spread 拷贝，testCodeIntent/gitRef 随行），语义与 createHarness 一致。
 * 约束：不触碰 worker / contracts / sidecar；只读既有测试文件。
 */
import { describe, expect, it } from 'vitest';
import type { FlowTemplate, StageResult } from '@dlc/contracts';
import type { StageConfig, StageContext, ToolExecutor, ToolHealth } from '@dlc/contracts-internal';
import { FlowEngineImpl } from '../src/flow-engine.js';
import { InMemoryValidationHistory, type ValidationHistory } from '../src/validation-history.js';
import {
  MemoryArtifactStore,
  MemoryConfigService,
  MemoryGateChain,
  MemoryHITL,
  MemoryHookRuntime,
  MemoryObservability,
  MemoryStageDocumentSource,
  successResult,
} from './mocks.js';

const PROJECT = 'proj-intent-flow';

/** 字段保留版 ToolExecutor：与 mocks.ts MemoryToolExecutor 同构，但全量 spread 拷贝（不剥 testCodeIntent/gitRef）。 */
class IntentPreservingToolExecutor implements ToolExecutor {
  /** stageId → 固定结果（每次返回浅拷贝，保留全部顶层字段）。 */
  results = new Map<string, StageResult>();
  calls: Array<{ ctx: StageContext; cfg: StageConfig }> = [];
  healthResult: ToolHealth = { ok: true, version: 'mock' };

  async executeStage(ctx: StageContext, cfg: StageConfig): Promise<StageResult> {
    this.calls.push({ ctx, cfg });
    const base = this.results.get(ctx.stageId) ?? successResult(ctx.stageId);
    // 全量 spread：testCodeIntent / gitRef 等 optional 顶层字段随行（引擎侧由 applyResult 消费）。
    return { ...base, metrics: { ...base.metrics } };
  }

  async health(): Promise<ToolHealth> {
    return this.healthResult;
  }
}

/**
 * 组装引擎（对齐 mocks.ts createHarness 接线，仅 ToolExecutor 换成本地字段保留版）。
 * resolveTemplate + config.templates 双注册（mergeAndLock 从 config.templates 读节点）。
 * 返回结构对齐 mocks.ts 的 Harness，仅 tool 为本地的 IntentPreservingToolExecutor。
 */
interface IntentHarness {
  engine: FlowEngineImpl;
  gate: MemoryGateChain;
  hitl: MemoryHITL;
  store: MemoryArtifactStore;
  config: MemoryConfigService;
  tool: IntentPreservingToolExecutor;
  obs: MemoryObservability;
  hooks: MemoryHookRuntime;
  docs: MemoryStageDocumentSource;
  validationHistory: ValidationHistory;
  clock: () => string;
}

function intentHarness(template: FlowTemplate): IntentHarness {
  const gate = new MemoryGateChain();
  const hitl = new MemoryHITL();
  const store = new MemoryArtifactStore();
  const config = new MemoryConfigService();
  const tool = new IntentPreservingToolExecutor();
  const obs = new MemoryObservability();
  const hooks = new MemoryHookRuntime();
  const validationHistory = new InMemoryValidationHistory();
  const docs = new MemoryStageDocumentSource();
  let tick = 0;
  const clock = () => {
    const s = String(tick++ % 60).padStart(2, '0');
    return `2026-01-01T00:00:${s}.000Z`;
  };
  const engine = new FlowEngineImpl({
    resolveTemplate: async () => template,
    gateChain: gate,
    hitlOrchestrator: hitl,
    artifactStore: store,
    configService: config,
    toolExecutor: tool,
    observability: obs,
    hookRuntime: hooks,
    validationHistory,
    stageDocumentSource: docs,
    now: clock,
  });
  config.templates.set(`${template.id}@${template.version}`, template); // mergeAndLock 读取节点
  return { engine, gate, hitl, store, config, tool, obs, hooks, validationHistory, clock, docs };
}

/**
 * 双阶段链：test-strategy（两拍第一拍，声明测试代码接入意图）→ test-case
 * （下游消费上游 testCodeIntent）。strategyHumanGate 开启时 test-strategy 挂 needs-review。
 */
function intentTemplate(overrides: { strategyHumanGate?: boolean } = {}): FlowTemplate {
  return {
    id: 'test/test-code-intent',
    version: 'v1',
    name: 'testCodeIntent 链',
    scope: 'project',
    status: 'active',
    nodes: [
      {
        stageId: 'test-strategy',
        libraryRef: 'test-strategy',
        dependsOn: [],
        optional: false,
        mode: 'ai',
        config: overrides.strategyHumanGate === true ? { humanGate: { enabled: true } } : undefined,
      },
      {
        stageId: 'test-case',
        libraryRef: 'test-case',
        dependsOn: [{ nodeId: 'test-strategy', waitFor: 'all' }],
        optional: false,
        mode: 'ai',
      },
    ],
  };
}

/** SUCCESS + 显式 testCodeIntent（sidecar 侧 test-strategy 产出的形状）。 */
function successWithIntent(intent: 'none' | 'automation'): StageResult {
  return { ...successResult('test-strategy'), testCodeIntent: intent };
}

function approveDecision(requestId: string) {
  return {
    requestId,
    projectId: PROJECT,
    stageId: 'test-strategy',
    decision: {
      decision: 'approve' as const,
      reviewer: 'reviewer',
      timestamp: '2026-01-01T00:00:01.000Z',
    },
  };
}

describe('testCodeIntent（ADR-002 行动12，orc-flow 内存引擎）', () => {
  it('test-strategy 产出 automation → StageState 落态 automation，下游 test-case ctx 透传 automation', async () => {
    const h = intentHarness(intentTemplate());
    h.tool.results.set('test-strategy', successWithIntent('automation'));

    const { alreadyRunning } = await h.engine.start({ projectId: PROJECT });
    expect(alreadyRunning).toBe(false);

    const final = h.engine.getPipeline(PROJECT);
    // 落态合并（done 直达路径）：result.testCodeIntent !== undefined → StageState.testCodeIntent 写入
    expect(final.stages['test-strategy']?.status).toBe('done');
    expect(final.stages['test-strategy']?.testCodeIntent).toBe('automation');
    // ctx 透传：buildStageContext 取 dependsOn 上游（done + testCodeIntent!==undefined）
    const testCaseCall = h.tool.calls.find((c) => c.ctx.stageId === 'test-case');
    expect(testCaseCall?.ctx.testCodeIntent).toBe('automation');
    expect(final.stages['test-case']?.status).toBe('done');
  });

  it('test-strategy 显式落 none → StageState 落 none，下游 ctx 沿用 none（显式声明优先）', async () => {
    const h = intentHarness(intentTemplate());
    h.tool.results.set('test-strategy', successWithIntent('none'));

    await h.engine.start({ projectId: PROJECT });
    const final = h.engine.getPipeline(PROJECT);
    expect(final.stages['test-strategy']?.testCodeIntent).toBe('none');
    const testCaseCall = h.tool.calls.find((c) => c.ctx.stageId === 'test-case');
    expect(testCaseCall?.ctx.testCodeIntent).toBe('none');
  });

  it('上游 result 未携带 testCodeIntent → 上游 state 不写该字段（optional），下游 ctx 不填', async () => {
    const h = intentHarness(intentTemplate());
    // 缺省 SUCCESS（无 testCodeIntent）：模拟存量/未接 test-strategy 意图声明的阶段
    h.tool.results.set('test-strategy', successResult('test-strategy'));

    await h.engine.start({ projectId: PROJECT });
    const final = h.engine.getPipeline(PROJECT);
    expect(final.stages['test-strategy']?.status).toBe('done');
    expect(final.stages['test-strategy']?.testCodeIntent).toBeUndefined();
    expect('testCodeIntent' in (final.stages['test-strategy'] as object)).toBe(false); // optional：无该键
    const testCaseCall = h.tool.calls.find((c) => c.ctx.stageId === 'test-case');
    expect(testCaseCall?.ctx.testCodeIntent).toBeUndefined();
    expect('testCodeIntent' in (testCaseCall?.ctx as object)).toBe(false);
  });

  it('needs-review 挂起时意图随落态存在，人工 approve 收口 done 后不丢（state 转移保字段）', async () => {
    const h = intentHarness(intentTemplate({ strategyHumanGate: true }));
    h.tool.results.set('test-strategy', successWithIntent('automation'));

    await h.engine.start({ projectId: PROJECT });
    // 第一拍完成 + 人工把关挂起：落态合并发生在 reviewState（needs-review 分支）
    const mid = h.engine.getPipeline(PROJECT);
    expect(mid.stages['test-strategy']?.status).toBe('needs-review');
    expect(mid.stages['test-strategy']?.testCodeIntent).toBe('automation');
    expect(h.hitl.requests.length).toBe(1);
    expect(mid.stages['test-case']?.status).toBe('pending'); // 上游未 done，下游不跑

    // 人工 approve → done；testCodeIntent 不应在状态机 ...state 展开中丢失
    await h.engine.submitDecision(approveDecision('r-intent-gate-1'));
    const final = h.engine.getPipeline(PROJECT);
    expect(final.stages['test-strategy']?.status).toBe('done');
    expect(final.stages['test-strategy']?.testCodeIntent).toBe('automation');
    // 下游在 approve 后才执行 → ctx 仍透传 automation
    const testCaseCall = h.tool.calls.find((c) => c.ctx.stageId === 'test-case');
    expect(testCaseCall?.ctx.testCodeIntent).toBe('automation');
    expect(final.stages['test-case']?.status).toBe('done');
  });

  it('多上游：取首个（dependsOn 声明序）done 且带意图者，显式 none 也占位胜出', async () => {
    // 三阶段：s1(none 显式) + s2(automation) 平行 → test-case dependsOn [s1, s2] 声明序
    const threeUpTemplate: FlowTemplate = {
      id: 'test/test-code-intent-multi',
      version: 'v1',
      name: 'testCodeIntent 多上游链',
      scope: 'project',
      status: 'active',
      nodes: [
        {
          stageId: 'strategy-none',
          libraryRef: 'test-strategy',
          dependsOn: [],
          optional: false,
          mode: 'ai',
        },
        {
          stageId: 'strategy-auto',
          libraryRef: 'test-strategy',
          dependsOn: [],
          optional: false,
          mode: 'ai',
        },
        {
          stageId: 'test-case',
          libraryRef: 'test-case',
          dependsOn: [
            { nodeId: 'strategy-none', waitFor: 'all' },
            { nodeId: 'strategy-auto', waitFor: 'all' },
          ],
          optional: false,
          mode: 'ai',
        },
      ],
    };
    const h = intentHarness(threeUpTemplate);
    h.tool.results.set('strategy-none', successWithIntent('none'));
    h.tool.results.set('strategy-auto', successWithIntent('automation'));

    await h.engine.start({ projectId: PROJECT });
    const testCaseCall = h.tool.calls.find((c) => c.ctx.stageId === 'test-case');
    // dependsOn 声明序：首个 done 且 testCodeIntent !== undefined 的是 strategy-none → none 胜出
    expect(h.engine.getPipeline(PROJECT).stages['test-case']?.status).toBe('done');
    expect(testCaseCall?.ctx.testCodeIntent).toBe('none');
  });
});
