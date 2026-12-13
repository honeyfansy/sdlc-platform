/**
 * @dlc/orc-gate — M-ORC-02 门禁编排：GateChain 责任链实现（L1→L2→L3 短路）。
 *
 * 职责（接缝 GateChain）：
 * - run：L1（规范检查）→ L2（规则检查）→ L3（AI 评估）短路责任链，GateReport 唯一汇聚点
 * - driftCheck：based_on 漂移检测（L2/编排层阻断）
 *
 * 短路语义（挂载点 A/B，v0.3 §契约#3）：
 *   L1 不过 → decision=block / decidedBy=l1，不跑 L2/L3
 *   L2 不过 → decision=block / decidedBy=l2（普通规则违规）；
 *             覆盖率规则 ac-mapping-coverage 未达标 → report-only flag / V2 block，
 *             同 decidedBy=l2（B1：覆盖率是确定性 L2 检查，非 L3），不跑 L3
 *   L1/L2 过 → L3：mode=shadow 时 decision 最多 flag（不阻断）；mode=block 时 flagged→block
 *   无 L3 配置 → 最后运行的确定性门禁（L2）判定放行（decision=pass / decidedBy=l2）
 *
 * 架构红线：
 * - 只 import @dlc/contracts + @dlc/contracts-internal（AT-1）；不读配置库（AT-2）
 * - 只产 GateReport 判定，绝不写 StageState（AT-3）；GATE_BLOCKED 由编排层/HTTP 映射（AT-6）
 * - 依赖注入：ArtifactStore（存 evidence）+ Observability（gate 事件）+ L3Evaluator（默认 Mock）；
 *   注入 HttpLlmEvaluator 即接入真实 LLM（缺 DLC_LLM_API_KEY/调用失败 → 评估器内部回退
 *   MockEvaluator，旁路不阻断、记日志，见 l3-http.ts）；
 *   可选 L3RuleSet → RuleBasedL3Evaluator（LLM 标志门禁：只标记不阻断，规则集版本化，WBS 7.1）
 */

import { randomUUID } from 'node:crypto';
import type { ArtifactRef, GateReport, TraceEvent } from '@dlc/contracts';
import type {
  ArtifactStore,
  DriftCheckInput,
  DriftCheckResult,
  GateChain,
  GateChainInput,
  Observability,
} from '@dlc/contracts-internal';
import { isAcBaseline, isAcMapping } from './coverage.js';
import type { CoverageSummary } from './coverage-gate.js';
import { runL1 } from './l1.js';
import { driftCheck as evaluateDrift, runL2 } from './l2.js';
import { MockEvaluator, writeL3Evidence, type L3EvaluatorResolver } from './l3.js';
import { RuleBasedL3Evaluator } from './l3-rules.js';
import type { L3RuleSet } from './l3-rules.js';
import { mergeBasedOn, mergeGateConfigs } from './merge-config.js';
import type { L2CoverageRuleInput, L3Evaluation, L3EvaluationInput, L3Evaluator, GateMode } from './types.js';

/**
 * 档位 → 最终判定（纯函数，ADR-014 D1）：只改判定强度，不动判定逻辑。
 * - strict：flag 升 block（含 L3 shadow 与 L2 覆盖率 report-only）
 * - relaxed：只放宽 L3 的概率判定（block→flag）；L1/L2 是确定性判定，不放宽
 * - audit-only：全跑全记、不阻断（block/flag 一律记 flag）
 * - standard：原判定（调用方短路，不进本函数）
 */
export function resolveGateDecision(
  mode: GateMode,
  report: Pick<GateReport, 'decision' | 'decidedBy'>,
): GateReport['decision'] {
  const decision = report.decision;
  if (mode === 'strict') return decision === 'flag' ? 'block' : decision;
  if (mode === 'relaxed') return report.decidedBy === 'l3' && decision === 'block' ? 'flag' : decision;
  return decision === 'pass' ? decision : 'flag';
}

export interface GateChainDeps {
  /** 产物契约库（存 L3 证据记录，Claim Check；失败不阻断门禁判定） */
  artifactStore: ArtifactStore;
  /** 观测（gate 事件，异步旁路不阻塞主流程） */
  observability: Observability;
  /** L3 评估器（缺省：注入 l3RuleSet 时用 RuleBasedL3Evaluator，否则 MockEvaluator，确定性；
   *  注入 HttpLlmEvaluator → 真实 LLM，缺 token/调用失败自动回退 MockEvaluator，旁路不阻断） */
  l3Evaluator?: L3Evaluator;
  /** 可选：L3 规则集注入 → 构造 RuleBasedL3Evaluator（LLM 标志门禁：只标记不阻断，规则集版本化） */
  l3RuleSet?: L3RuleSet;
  /**
   * 可选：evaluatorRef → L3Evaluator 解析器（按 GateConfig.l3.evaluatorRef 分发评估器）。
   * 解析不到时回退缺省评估器（#evaluator）。缺省不注入 = 全程单一评估器（向后兼容）。
   */
  resolveEvaluator?: L3EvaluatorResolver;
}

/** GateReport.l2 附加覆盖率汇总（冻结契约无该字段，附加输出供 pipeline.json/Dashboard JSON 消费） */
type L2ReportWithCoverage = NonNullable<GateReport['l2']> & { coverage: CoverageSummary };

export class GateChainImpl implements GateChain {
  readonly #store: ArtifactStore;
  readonly #obs: Observability;
  readonly #evaluator: L3Evaluator;
  readonly #resolveEvaluator: L3EvaluatorResolver | undefined;

  constructor(deps: GateChainDeps) {
    this.#store = deps.artifactStore;
    this.#obs = deps.observability;
    this.#resolveEvaluator = deps.resolveEvaluator;
    // 缺省行为保持：无 l3Evaluator 且无 l3RuleSet → MockEvaluator；
    // 注入 l3RuleSet → RuleBasedL3Evaluator（只标记不阻断，人裁决）
    this.#evaluator =
      deps.l3Evaluator ?? (deps.l3RuleSet ? new RuleBasedL3Evaluator(deps.l3RuleSet) : new MockEvaluator());
  }

  /** 按 evaluatorRef 选评估器。配了 resolveEvaluator 时，解析不到即视为配置错误（只严不松，无兜底）。 */
  #evaluatorFor(evaluatorRef: string): L3Evaluator {
    if (this.#resolveEvaluator !== undefined) {
      const resolved = this.#resolveEvaluator(evaluatorRef);
      if (resolved !== undefined) return resolved;
      throw new Error(`L3 评估器未注册: '${evaluatorRef}'（配了 evaluatorRef 就必须可解析，不配才当没有）`);
    }
    return this.#evaluator;
  }

  /** 门禁责任链 L1→L2→L3：短路，返回 GateReport（decision/decidedBy/l1/l2/l3/evidenceRef） */
  async run(input: GateChainInput): Promise<GateReport> {
    const report = await this.#evaluate(input);
    const mode = mergeGateConfigs(input.stageConfig.gates).mode ?? 'standard';
    if (mode === 'standard') return report; // 缺省档：行为与 3.6.0 完全一致
    const decision = resolveGateDecision(mode, report);
    const next: GateReport = { ...report, decision, gateMode: mode };
    if (decision !== report.decision) {
      // 档位改写了层判定：单独留痕，层事件保留原判（谁判的、被谁改写，两条都能查）
      this.#emitGate(input.traceId, input.stageId, decision, mode);
    }
    return next;
  }

  /** 档位生效前的责任链本体（原 run 语义，未做任何强度调整） */
  async #evaluate(input: GateChainInput): Promise<GateReport> {
    const { projectId, stageId, stageConfig, stageContext, artifacts, traceId } = input;
    const eff = mergeGateConfigs(stageConfig.gates);
    const report: GateReport = { decision: 'pass', decidedBy: 'l1' };

    // ================= L1：规范检查（确定性，短路；配了才 validate，不配就当没有） =================
    // 仅当合并后的门禁配置含 L1（l1.schema 存在）时运行 L1（含 metaHeader 基础契约检查 + 额外 schema）。
    // 未配置 L1 → 跳过 L1，不做任何兜底校验。
    if (eff.l1 !== undefined) {
      const l1 = runL1(artifacts, eff.l1.schema);
      report.l1 = { passed: l1.passed, errors: l1.errors };
      this.#emitGate(traceId, stageId, l1.passed ? 'pass' : 'block');
      if (!l1.passed) {
        report.decision = 'block';
        report.decidedBy = 'l1';
        return report; // 短路：不跑 L2/L3
      }
    }

    // ================= L2：规则检查（确定性，短路） =================
    // B1 覆盖率门禁：gate config 声明 ac-mapping-coverage 时，从 ArtifactStore 解析
    // 覆盖率输入（AC 基线 + 用例映射）；解析失败 → undefined → 该规则按"缺少输入"违规
    // （只严不松：声明了规则但无法验证即不通过），不静默跳过
    let coverage: L2CoverageRuleInput | undefined;
    if (eff.l2.rules.some((r) => r === 'ac-mapping-coverage' || r.startsWith('ac-mapping-coverage:'))) {
      coverage = await this.#loadCoverageInputs(artifacts, stageContext.stageInputs);
    }
    const l2 = runL2({
      artifacts,
      stageInputs: stageContext.stageInputs,
      rules: eff.l2.rules,
      coverage,
    });
    report.l2 = { passed: l2.passed, violations: l2.violations };
    // 覆盖率汇总（acVersion/分子分母/未覆盖清单）挂到 l2 段（GateReport 冻结契约无该字段，
    // 以附加字段输出，pipeline.json/Dashboard 按 JSON 消费；详见 coverage.md）
    if (l2.coverage) {
      (report.l2 as L2ReportWithCoverage).coverage = l2.coverage;
    }
    if (!l2.passed) {
      // 普通规则违规 → block（只严不松）；覆盖率规则 report-only → flag（V1 不阻断），
      // blockMode（V2）→ block；两种都 decidedBy='l2'（覆盖率是确定性 L2 检查，非 L3）
      const decision = l2.decision ?? 'block';
      report.decision = decision;
      report.decidedBy = 'l2';
      this.#emitGate(traceId, stageId, decision);
      return report; // 短路：不跑 L3
    }
    this.#emitGate(traceId, stageId, 'pass');

    // ================= L3：AI 评估（挂载点 B） =================
    if (!eff.l3) {
      // 无 L3 配置：最后运行的确定性门禁（L2）判定放行
      report.decision = 'pass';
      report.decidedBy = 'l2';
      return report;
    }

    const basedOn = mergeBasedOn(artifacts);
    // 解析产物内容（Claim Check → 文本）供语义规则 / 真实 LLM 评估内容；解析失败逐个跳过（旁路）。
    const artifactContents: Record<string, string> = {};
    for (const a of artifacts) {
      try {
        const { content } = await this.#store.resolve(a);
        artifactContents[a.artifactId] =
          typeof content === 'string' ? content : Buffer.from(content).toString('utf8');
      } catch {
        // 内容不可解析：跳过，评估器回退元数据面启发式。
      }
    }
    const l3Input: L3EvaluationInput = {
      evaluatorRef: eff.l3.evaluatorRef,
      artifacts,
      basedOn,
      stageInputs: stageContext.stageInputs,
      ...(Object.keys(artifactContents).length > 0 ? { artifactContents } : {}),
      projectId,
      stageId,
      traceId,
    };

    let evaluation: L3Evaluation;
    try {
      evaluation = await this.#evaluatorFor(eff.l3.evaluatorRef).evaluate(l3Input);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#emitGate(traceId, stageId, 'error');
      // 只严不松：评估失败不静默放行；shadow 最多 flag，block 直接打回
      report.l3 = { score: 0, risk: 'high', flagged: true };
      report.decision = eff.l3.mode === 'block' ? 'block' : 'flag';
      report.decidedBy = 'l3';
      this.#emitGate(traceId, stageId, report.decision);
      void msg; // 错误明细经观测事件链路留痕
      return report;
    }

    report.l3 = { score: evaluation.score, risk: evaluation.risk, flagged: evaluation.flagged };

    // F-405 证据链：评估证据写 ArtifactStore（Claim Check，报告只存引用）；写入失败不阻断判定
    try {
      const evidence = await writeL3Evidence(this.#store, {
        stageId,
        artifacts,
        evaluatorRef: eff.l3.evaluatorRef,
        evaluation,
        basedOn,
      });
      report.evidenceRef = evidence.ref;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#emitGate(traceId, stageId, 'error');
      void msg;
    }

    if (eff.l3.mode === 'block') {
      // block 模式：flagged → 阻断（F-402 升级路径后的严格档）
      report.decision = evaluation.flagged ? 'block' : 'pass';
    } else {
      // shadow 模式（首期默认）：decision 最多 flag，不阻断流转（看板标红 + 入监控）
      report.decision = evaluation.flagged ? 'flag' : 'pass';
    }
    report.decidedBy = 'l3';
    this.#emitGate(traceId, stageId, report.decision);
    return report;
  }

  /** based_on 漂移检测：basedOn 落后于上游最新版本 → stale=true + staleKeys（L2/编排层阻断） */
  async driftCheck(input: DriftCheckInput): Promise<DriftCheckResult> {
    return evaluateDrift(input);
  }

  /** 观测旁路：gate 事件（type='gate'，span 树节点），异步不阻塞主流程 */
  #emitGate(traceId: string, stageId: string, status: string, gateMode?: GateMode): void {
    const event: TraceEvent = {
      traceId,
      spanId: randomUUID(),
      type: 'gate',
      stageId,
      status,
      channel: 'orchestration',
      timestamp: new Date().toISOString(),
      ...(gateMode !== undefined ? { gateMode } : {}),
    };
    void this.#obs.emit(event).catch(() => {
      /* 观测失败不影响门禁判定 */
    });
  }

  /**
   * B1 覆盖率门禁输入解析（Claim Check 落库读取）：
   * - AC 基线：优先上游 stageInputs（req 阶段 ac-baseline 快照），其次本阶段产物
   * - 用例映射：优先本阶段产物（SK-04 用例 maps_to 映射文档），其次上游
   * 内容按形状识别（isAcBaseline/isAcMapping）；解析失败/缺失 → undefined，
   * L2 规则按"缺少输入"违规（只严不松，不静默跳过）。
   * 真实 ArtifactStore 接入留集成阶段（本阶段用内存/文件 stub）。
   */
  async #loadCoverageInputs(
    artifacts: ArtifactRef[],
    stageInputs: ArtifactRef[],
  ): Promise<L2CoverageRuleInput | undefined> {
    const baseline = await this.#resolveFirst(stageInputs.concat(artifacts), isAcBaseline);
    const mapping = await this.#resolveFirst(artifacts.concat(stageInputs), isAcMapping);
    if (!baseline || !mapping) return undefined;
    return { baseline, mapping };
  }

  /** 按形状守卫逐个尝试解析产物内容（内容缺失/非 JSON/形状不符 → 跳过找下一个） */
  async #resolveFirst<T>(refs: ArtifactRef[], guard: (x: unknown) => x is T): Promise<T | undefined> {
    for (const ref of refs) {
      try {
        const { content } = await this.#store.resolve(ref);
        const text = typeof content === 'string' ? content : Buffer.from(content).toString('utf8');
        const parsed: unknown = JSON.parse(text);
        if (guard(parsed)) return parsed;
      } catch {
        /* 该产物不可解析，尝试下一个 */
      }
    }
    return undefined;
  }
}
