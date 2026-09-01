/**
 * SK-04 双时点调度编排（纯逻辑，MVP 不接真实 LLM）—— 对齐《SK04-用例粒度档位设计-v1.md》§3.4/§7.1。
 *
 * 调度模型（§7.1）：一阶段两动作、两个时点、两份产物批次。
 *  - T1 前置调度（test-case 阶段挂载）：readiness 门 = 需求+架构+策略已裁决（复用 FlowTemplateInterpreter 的
 *    readiness 门 `isStageReady`，对应默认模板 test-case 节点依赖 requirement×architecture×test-strategy）；
 *    生成 E2E + API + 集成草案；附带承诺登记表（单元档 promise=post 登记，status=pending-post）+ 前置档覆盖率。
 *  - T2 后置调度（develop 完成后，DAG dependsOn 边 develop→T2）：readiness 门 = develop 产物齐备（develop done）；
 *    生成单元 + 集成细节后补；附带映射补全检查 + 总覆盖率；合并为用例集 v2。
 *
 * 架构红线（AT-1 / 接缝）：本模块只依赖 @dlc/contracts（数据）+ @dlc/contracts-internal（ToolExecutor 接口，
 * 构造器注入）+ 本包内既有纯函数（template-interpreter 的 readiness 门）。用例"生成"一律经注入的
 * ToolExecutor.executeStage（mock 实现），不接真实 LLM；调度器负责计划、对账、登记与 L1 校验。
 *
 * 工具产物契约：executeStage 返回的 StageResult.artifacts 中须含一个 `sk04:json:` 前缀的 uri 数据载体
 * （`encodeCaseManifest` 编码的用例清单），调度器经 `findCaseManifest` 解析并与生成计划对账。
 */
import type {
  ArtifactRef,
  StageConfig,
  StageContext,
  StageNode,
  StageResult,
  StageState,
} from '@dlc/contracts';
import type { ToolExecutor } from '@dlc/contracts-internal';
import { isStageReady, type ReadinessVerdict } from '../template-interpreter.js';
import {
  buildCommitmentRegistry,
  computeCoverage,
  mergeCommitments,
} from './commitment-registry.js';
import { checkR4, checkR5, DEFAULT_COVERAGE_GATE, type L1RuleResult } from './l1-checks.js';
import { classifyTier } from './tier-classifier.js';
import type {
  BatchId,
  BatchManifest,
  CandidateScenario,
  ClassifiedScenario,
  GenerationSlot,
  TestCase,
} from './types.js';

// ===========================================================================
// 工具产物契约：sk04 用例清单载体（uri = `sk04:json:` + urlencoded JSON）
// ===========================================================================

/** 用例清单数据载体前缀（executeStage 返回产物 uri 的识别标记）。 */
export const MANIFEST_PREFIX = 'sk04:json:';

/** 编码用例清单到产物 uri（工具侧/mock 使用）。 */
export function encodeCaseManifest(batch: BatchId, cases: TestCase[]): string {
  return `${MANIFEST_PREFIX}${encodeURIComponent(JSON.stringify({ batch, cases }))}`;
}

/** 解析用例清单载体（解码失败或字段不符返回 null）。 */
export function parseCaseManifest(uri: string): { batch: BatchId; cases: TestCase[] } | null {
  if (!uri.startsWith(MANIFEST_PREFIX)) return null;
  try {
    const raw = JSON.parse(decodeURIComponent(uri.slice(MANIFEST_PREFIX.length))) as unknown;
    if (
      typeof raw === 'object' &&
      raw !== null &&
      (raw as { batch?: unknown }).batch !== undefined &&
      Array.isArray((raw as { cases?: unknown }).cases)
    ) {
      return raw as { batch: BatchId; cases: TestCase[] };
    }
    return null;
  } catch {
    return null;
  }
}

/** 从工具执行结果中查找用例清单（遍历 artifacts 找 sk04:json: 载体）。 */
export function findCaseManifest(result: StageResult): { batch: BatchId; cases: TestCase[] } | null {
  for (const artifact of result.artifacts) {
    const parsed = parseCaseManifest(artifact.uri);
    if (parsed !== null) return parsed;
  }
  return null;
}

// ===========================================================================
// SK-04 子 DAG（readiness 门复用 FlowTemplateInterpreter.isStageReady）
// ===========================================================================

/** T1 前置调度的 readiness 节点：test-case 依赖 requirement×architecture（all）+ 策略 test-strategy（any/optional，跳过不影响）。 */
export const SK04_T1_NODES: StageNode[] = [
  {
    stageId: 'test-case',
    libraryRef: 'test-case',
    dependsOn: [
      { nodeId: 'requirement', waitFor: 'all' },
      { nodeId: 'architecture', waitFor: 'all' },
      { nodeId: 'test-strategy', waitFor: 'any', optional: true },
    ],
    optional: false,
    mode: 'ai',
  },
];

/** T2 后置调度的 readiness 节点：develop done 即就绪（dependsOn 边 develop→T2，§7.1 已定案）。 */
export const SK04_T2_NODES: StageNode[] = [
  {
    stageId: 'sk04-t2',
    libraryRef: 'test-case',
    dependsOn: [{ nodeId: 'develop', waitFor: 'all' }],
    optional: false,
    mode: 'ai',
  },
];

/** T1 readiness 门输入（requirement/architecture 必填；策略缺省视为已跳过——策略跳过不影响，§3.1）。 */
export interface T1ReadinessStates {
  requirement: StageState;
  architecture: StageState;
  strategy?: StageState;
}

/**
 * T1 readiness 门（纯函数）：复用 FlowTemplateInterpreter.isStageReady。
 * 满足 = requirement done ∧ architecture done ∧（策略 done ∨ 策略显式 skipped[optional 边]）。
 */
export function evaluateT1Readiness(states: T1ReadinessStates, now = '2026-01-01T00:00:00.000Z'): ReadinessVerdict {
  const strategy: StageState = states.strategy ?? {
    status: 'skipped',
    mode: 'ai',
    artifacts: [],
    updatedAt: now,
  };
  return isStageReady({
    stageId: 'test-case',
    states: { requirement: states.requirement, architecture: states.architecture, 'test-strategy': strategy },
    nodes: new Map(SK04_T1_NODES.map((n) => [n.stageId, n])),
  });
}

/** T2 readiness 门（纯函数）：develop done 即就绪。 */
export function evaluateT2Readiness(dev: StageState): ReadinessVerdict {
  return isStageReady({
    stageId: 'sk04-t2',
    states: { develop: dev },
    nodes: new Map(SK04_T2_NODES.map((n) => [n.stageId, n])),
  });
}

// ===========================================================================
// 生成计划（纯函数：裁决"该生成什么"）
// ===========================================================================

/** T1 生成计划：E2E/API（front）+ 集成草案（integration-draft）。单元档禁止进入计划（R4）。 */
export function planT1(classified: ClassifiedScenario[]): GenerationSlot[] {
  return classified
    .filter((c) => c.verdict.tier !== 'unit')
    .map((c) => ({
      scenarioId: c.scenario.id,
      tier: c.verdict.tier,
      kind: c.verdict.tier === 'integration' ? 'integration-draft' : 'front',
    }));
}

/** T2 生成计划：单元（unit）+ 集成细节（integration-detail）。 */
export function planT2(classified: ClassifiedScenario[]): GenerationSlot[] {
  return classified
    .filter((c) => c.verdict.tier === 'unit' || c.verdict.tier === 'integration')
    .map((c) => ({
      scenarioId: c.scenario.id,
      tier: c.verdict.tier,
      kind: c.verdict.tier === 'unit' ? 'unit' : 'integration-detail',
    }));
}

/** 生成计划完整性对账：每个计划槽位恰好产出一条用例，且无计划外用例。 */
export function checkGenerationPlan(
  planned: GenerationSlot[],
  cases: TestCase[],
  batch: BatchId,
): L1RuleResult {
  const violations: string[] = [];
  const slots = new Map(planned.map((p) => [`${p.scenarioId}:${p.tier}`, p]));
  const produced = new Set<string>();
  for (const c of cases) {
    const key = `${c.scenarioId}:${c.tier}`;
    if (c.batch !== batch) violations.push(`用例批次不符: ${c.caseId}（期望 ${batch}，实际 ${c.batch}）`);
    const slot = slots.get(key);
    if (slot === undefined) violations.push(`用例不在生成计划内: ${c.caseId}（${key}）`);
    else produced.add(key);
  }
  for (const p of planned) {
    if (!produced.has(`${p.scenarioId}:${p.tier}`)) {
      violations.push(`计划槽位未产出用例: ${p.scenarioId}（${p.tier}/${p.kind}）`);
    }
  }
  return { rule: 'GEN', pass: violations.length === 0, violations };
}

// ===========================================================================
// 双时点调度器
// ===========================================================================

/** 调度器构造选项。 */
export interface Sk04ScheduleOptions {
  /** 用例生成执行体（MVP 注入 mock；生产接边车 ToolExecutor，I-20）。 */
  executor: ToolExecutor;
  /** 可注入时钟（测试确定性；默认 ISO now）。 */
  now?: () => string;
  /** 覆盖率门禁线（默认 0.8，§5.4）。 */
  coverageGate?: number;
}

/** T1 前置调度输入（只读，上下文封闭 F-302：不读任何代码产物）。 */
export interface T1Input {
  projectId: string;
  /** 输入版本快照（based_on：{req_rev, arch_rev, strategy_rev}，§7.4 防漂移）。 */
  basedOn: Record<string, string>;
  reqState: StageState;
  archState: StageState;
  strategyState?: StageState;
  /** 冻结 AC 全集（分母；人工签核冻结，执行方无权增删，§5.2）。 */
  frozenACs: string[];
  /** 候选场景清单（含需求/契约映射与判定事实）。 */
  scenarios: CandidateScenario[];
  /** 上游产物引用（req-doc/arch-doc/test-strategy），作为工具阶段输入。 */
  upstreamArtifacts: ArtifactRef[];
}

/** T1 调度结果。 */
export interface T1Result {
  ok: boolean;
  /** 未就绪/校验失败原因（ok=false 时）。 */
  reasons?: string[];
  manifest?: BatchManifest;
}

/** T2 后置调度输入（develop 产物齐备后触发）。 */
export interface T2Input {
  projectId: string;
  basedOn: Record<string, string>;
  devState: StageState;
  /** develop 产物引用（源码/接口签名/行为，作为工具阶段输入）。 */
  devArtifacts: ArtifactRef[];
  /** develop 产物暴露的真实符号（R5 检查对象，§4.4 规则 1）。 */
  devSymbols: string[];
  frozenACs: string[];
  /** 全量场景（与 T1 同批，保证登记表合并确定）。 */
  scenarios: CandidateScenario[];
  /** T1 产物（用例集 v1 + 承诺登记表），用于合并。 */
  v1: BatchManifest;
  upstreamArtifacts: ArtifactRef[];
}

/** T2 调度结果。 */
export interface T2Result {
  ok: boolean;
  reasons?: string[];
  manifest?: BatchManifest;
}

/** 全流程（V1 串行：T1 → dev → T2）结果。 */
export interface ScheduleResult {
  ok: boolean;
  reasons?: string[];
  v1?: BatchManifest;
  v2?: BatchManifest;
}

/** 全流程输入（V1 串行先行不返工，§3.4）。 */
export interface FullScheduleInput {
  t1: T1Input;
  t2: T2Input;
}

/**
 * SK-04 双时点调度器：T1（前置档 + 集成草案 + 承诺登记）与 T2（单元 + 集成细节 + 合并）。
 * 只依赖注入的 ToolExecutor 接口；档位分类 / 承诺登记 / 计划 / 对账 / L1 校验均为本包纯函数。
 */
export class Sk04Scheduler {
  private readonly executor: ToolExecutor;
  private readonly now: () => string;
  private readonly coverageGate: number;

  constructor(options: Sk04ScheduleOptions) {
    this.executor = options.executor;
    this.now = options.now ?? (() => new Date().toISOString());
    this.coverageGate = options.coverageGate ?? DEFAULT_COVERAGE_GATE;
  }

  /**
   * T1 前置调度（§7.1）：readiness 门通过后，生成 E2E/API/集成草案，登记全部档位承诺（单元档 pending-post），
   * 计算前置档覆盖率。校验：R4（T1 禁止单元档用例）+ 生成计划完整性 + 批次一致。
   */
  async runT1(input: T1Input): Promise<T1Result> {
    const gate = evaluateT1Readiness(
      { requirement: input.reqState, architecture: input.archState, strategy: input.strategyState },
      this.now(),
    );
    if (!gate.ready) return { ok: false, reasons: gate.reasons };

    const now = this.now();
    const classified = classifyAll(input.scenarios);
    const plan = planT1(classified);
    // 计划侧 R4：单元档不得进入 T1 计划（防御性；planT1 已过滤，双保险）。
    const planR4 = checkR4(plan.map((p) => ({ caseId: `${input.projectId}:${p.scenarioId}`, tier: p.tier })));
    if (!planR4.pass) return { ok: false, reasons: planR4.violations };

    const result = await this.executor.executeStage(this.buildContext(input.projectId, 'v1', input.upstreamArtifacts), this.buildConfig('v1'));
    if (result.status !== 'SUCCESS') {
      return {
        ok: false,
        reasons: [`T1 工具执行未成功: ${result.status}${result.failure !== undefined ? `（${result.failure.reason}）` : ''}`],
      };
    }
    const manifest = findCaseManifest(result);
    if (manifest === null) {
      return { ok: false, reasons: ['T1 工具产物缺少 sk04 用例清单（期望含 sk04:json: uri 载体）'] };
    }
    if (manifest.batch !== 'v1') {
      return { ok: false, reasons: [`T1 期望 batch=v1，工具返回 ${manifest.batch}`] };
    }

    // R4（产物侧，§4.4 规则 2：T1 产出单元档即视为幻觉）先于计划对账裁决，
    // 使"T1 禁止单元档"作为独立 L1/L2 语义可观测（计划对账同样会拦截，但归因不同）。
    const r4 = checkR4(manifest.cases);
    if (!r4.pass) return { ok: false, reasons: r4.violations };
    // 生成计划完整性对账：每个计划槽位恰好产出一条用例，且无计划外用例。
    const integrity = checkGenerationPlan(plan, manifest.cases, 'v1');
    if (!integrity.pass) return { ok: false, reasons: integrity.violations };

    // 承诺登记（全部档位；单元档 pending-post）+ 前置档覆盖率（§5.3 T1 判定）。
    const commitments = buildCommitmentRegistry(classified, now);
    const coverage = computeCoverage(commitments, input.frozenACs, {
      scope: 'front',
      gate: this.coverageGate,
    });
    const cases: TestCase[] = manifest.cases.map((c) => ({ ...c, batch: 'v1', status: 'draft' }));

    return {
      ok: true,
      manifest: { batch: 'v1', cases, commitments, coverage, generatedAt: now },
    };
  }

  /**
   * T2 后置调度（§7.1）：develop done 后生成单元 + 集成细节，合并为用例集 v2，更新承诺登记表
   * （unit pending-post → draft；集成细节 generated_at 刷新），计算总覆盖率。
   * 校验：R5（单元用例断言符号 ∈ develop 产物）+ 生成计划完整性 + 批次一致。
   */
  async runT2(input: T2Input): Promise<T2Result> {
    const gate = evaluateT2Readiness(input.devState);
    if (!gate.ready) return { ok: false, reasons: gate.reasons };

    const now = this.now();
    const classified = classifyAll(input.scenarios);
    const plan = planT2(classified);
    const result = await this.executor.executeStage(
      this.buildContext(input.projectId, 'v2', [...input.upstreamArtifacts, ...input.devArtifacts]),
      this.buildConfig('v2'),
    );
    if (result.status !== 'SUCCESS') {
      return {
        ok: false,
        reasons: [`T2 工具执行未成功: ${result.status}${result.failure !== undefined ? `（${result.failure.reason}）` : ''}`],
      };
    }
    const manifest = findCaseManifest(result);
    if (manifest === null) {
      return { ok: false, reasons: ['T2 工具产物缺少 sk04 用例清单（期望含 sk04:json: uri 载体）'] };
    }
    if (manifest.batch !== 'v2') {
      return { ok: false, reasons: [`T2 期望 batch=v2，工具返回 ${manifest.batch}`] };
    }

    // 对账 + R5（§4.4 规则 1：单元用例断言必须引用 develop 产物真实符号）。
    const integrity = checkGenerationPlan(plan, manifest.cases, 'v2');
    if (!integrity.pass) return { ok: false, reasons: integrity.violations };
    const r5 = checkR5(manifest.cases, input.devSymbols);
    if (!r5.pass) return { ok: false, reasons: r5.violations };

    // 承诺更新（unit pending-post → draft）+ 总覆盖率（§5.3 T2 汇合点判定）。
    const commitments = mergeCommitments(input.v1.commitments, classified, now);
    const coverage = computeCoverage(commitments, input.frozenACs, {
      scope: 'total',
      gate: this.coverageGate,
    });
    const cases: TestCase[] = [
      ...input.v1.cases,
      ...manifest.cases.map((c) => ({ ...c, batch: 'v2' as const, status: 'draft' as const })),
    ];

    return {
      ok: true,
      manifest: { batch: 'v2', cases, commitments, coverage, generatedAt: now },
    };
  }

  /** 全流程（V1 串行，§3.4）：T1 → T2，任一时点失败即中止并返回原因。 */
  async runSchedule(input: FullScheduleInput): Promise<ScheduleResult> {
    const t1 = await this.runT1(input.t1);
    if (!t1.ok || t1.manifest === undefined) {
      return { ok: false, reasons: t1.reasons ?? ['T1 未通过'] };
    }
    const t2 = await this.runT2({ ...input.t2, v1: t1.manifest });
    if (!t2.ok || t2.manifest === undefined) {
      return { ok: false, reasons: t2.reasons ?? ['T2 未通过'] };
    }
    return { ok: true, v1: t1.manifest, v2: t2.manifest };
  }

  // -------------------------------------------------------------------------
  // 内部实现
  // -------------------------------------------------------------------------

  private buildContext(projectId: string, batch: BatchId, stageInputs: ArtifactRef[]): StageContext {
    // goalRef 按时点语义（T1/T2，§3.4），与批次 v1/v2 一一对应，供执行体识别调度时点。
    const timepoint = batch === 'v1' ? 't1' : 't2';
    return {
      projectId,
      // TODO(seams)：StageContext.stageId 收窄为阶段库联合类型（P1 已用 as 断言，集成阶段裁决）。
      stageId: 'test-case' as StageContext['stageId'],
      stageInputs,
      goalRef: `sk04:${timepoint}`,
      traceId: `${projectId}:sk04:${timepoint}`,
    };
  }

  private buildConfig(batch: BatchId): StageConfig {
    return {
      templateRef: { id: 'dlc/default-flow', version: 'v1.0.0' },
      promptRef: `sk04/${batch}`,
      gates: [],
    };
  }
}

/** 对场景清单统一分类（确定性，同输入同输出）。 */
function classifyAll(scenarios: CandidateScenario[]): ClassifiedScenario[] {
  return scenarios.map((scenario) => ({ scenario, verdict: classifyTier(scenario) }));
}
