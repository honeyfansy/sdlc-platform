/**
 * @dlc/orc-gate — M-ORC-02 门禁编排：GateChain 责任链实现（L1→L2→L3 短路）。
 *
 * 职责（接缝 GateChain）：
 * - run：L1（规范检查）→ L2（规则检查）→ L3（AI 评估）短路责任链，GateReport 唯一汇聚点
 * - driftCheck：based_on 漂移检测（L2/编排层阻断）
 *
 * 短路语义（挂载点 A/B，v0.3 §契约#3）：
 *   L1 不过 → decision=block / decidedBy=l1，不跑 L2/L3
 *   L2 不过 → decision=block / decidedBy=l2，不跑 L3
 *   L1/L2 过 → L3：mode=shadow 时 decision 最多 flag（不阻断）；mode=block 时 flagged→block
 *   无 L3 配置 → 最后运行的确定性门禁（L2）判定放行（decision=pass / decidedBy=l2）
 *
 * 架构红线：
 * - 只 import @dlc/contracts + @dlc/contracts-internal（AT-1）；不读配置库（AT-2）
 * - 只产 GateReport 判定，绝不写 StageState（AT-3）；GATE_BLOCKED 由编排层/HTTP 映射（AT-6）
 * - 依赖注入：ArtifactStore（存 evidence）+ Observability（gate 事件）+ L3Evaluator（默认 Mock）
 */

import { randomUUID } from 'node:crypto';
import type { GateReport, TraceEvent } from '@dlc/contracts';
import type {
  ArtifactStore,
  DriftCheckInput,
  DriftCheckResult,
  GateChain,
  GateChainInput,
  Observability,
} from '@dlc/contracts-internal';
import { runL1 } from './l1.js';
import { driftCheck as evaluateDrift, runL2 } from './l2.js';
import { MockEvaluator, writeL3Evidence } from './l3.js';
import { mergeBasedOn, mergeGateConfigs } from './merge-config.js';
import type { L3Evaluation, L3EvaluationInput, L3Evaluator } from './types.js';

export interface GateChainDeps {
  /** 产物契约库（存 L3 证据记录，Claim Check；失败不阻断门禁判定） */
  artifactStore: ArtifactStore;
  /** 观测（gate 事件，异步旁路不阻塞主流程） */
  observability: Observability;
  /** L3 评估器（缺省 MockEvaluator，确定性） */
  l3Evaluator?: L3Evaluator;
}

export class GateChainImpl implements GateChain {
  readonly #store: ArtifactStore;
  readonly #obs: Observability;
  readonly #evaluator: L3Evaluator;

  constructor(deps: GateChainDeps) {
    this.#store = deps.artifactStore;
    this.#obs = deps.observability;
    this.#evaluator = deps.l3Evaluator ?? new MockEvaluator();
  }

  /** 门禁责任链 L1→L2→L3：短路，返回 GateReport（decision/decidedBy/l1/l2/l3/evidenceRef） */
  async run(input: GateChainInput): Promise<GateReport> {
    const { projectId, stageId, stageConfig, stageContext, artifacts, traceId } = input;
    const eff = mergeGateConfigs(stageConfig.gates);
    const report: GateReport = { decision: 'pass', decidedBy: 'l1' };

    // ================= L1：规范检查（确定性，短路） =================
    const l1 = runL1(artifacts, eff.l1?.schema);
    report.l1 = { passed: l1.passed, errors: l1.errors };
    this.#emitGate(traceId, stageId, l1.passed ? 'pass' : 'block');
    if (!l1.passed) {
      report.decision = 'block';
      report.decidedBy = 'l1';
      return report; // 短路：不跑 L2/L3
    }

    // ================= L2：规则检查（确定性，短路） =================
    const l2 = runL2({
      artifacts,
      stageInputs: stageContext.stageInputs,
      rules: eff.l2.rules,
    });
    report.l2 = { passed: l2.passed, violations: l2.violations };
    this.#emitGate(traceId, stageId, l2.passed ? 'pass' : 'block');
    if (!l2.passed) {
      report.decision = 'block';
      report.decidedBy = 'l2';
      return report; // 短路：不跑 L3
    }

    // ================= L3：AI 评估（挂载点 B） =================
    if (!eff.l3) {
      // 无 L3 配置：最后运行的确定性门禁（L2）判定放行
      report.decision = 'pass';
      report.decidedBy = 'l2';
      return report;
    }

    const basedOn = mergeBasedOn(artifacts);
    const l3Input: L3EvaluationInput = {
      evaluatorRef: eff.l3.evaluatorRef,
      artifacts,
      basedOn,
      stageInputs: stageContext.stageInputs,
      projectId,
      stageId,
      traceId,
    };

    let evaluation: L3Evaluation;
    try {
      evaluation = await this.#evaluator.evaluate(l3Input);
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
  #emitGate(traceId: string, stageId: string, status: string): void {
    const event: TraceEvent = {
      traceId,
      spanId: randomUUID(),
      type: 'gate',
      stageId,
      status,
      channel: 'orchestration',
      timestamp: new Date().toISOString(),
    };
    void this.#obs.emit(event).catch(() => {
      /* 观测失败不影响门禁判定 */
    });
  }
}
