/**
 * @dlc/orc-human — M-ORC-03 人工把关编排（拦·人）
 *
 * 职责：Human-in-the-Loop 验证编排 —— 登记人工把关挂起请求（内存 pending 队列）、
 * 发起 human-gate TraceEvent 埋点、产出决策命令（CommandEnvelope，AT-5 requestId 幂等）与
 * 决策解释、评估超时策略；打回反馈（F-607 反馈即数据）经 ArtifactStore 持久化。
 *
 * 架构红线：
 *   - AT-1 依赖边界：只 import @dlc/contracts + @dlc/contracts-internal，不 import 其他 orc-* 包
 *     （尤其禁止 import orc-config —— 配置由 orc-flow 下发 StageConfig，本包只消费）。
 *   - AT-3 绝不写 StageState：状态转移执行归 orc-flow 的 FlowEngine.submitDecision，
 *     本包只出"把关请求 / 决策命令 / 决策解释 / human-gate 事件"。
 *   - 组合模型：构造器注入 ArtifactStore（拒绝信息持久化）+ Observability（事件埋点），
 *     单测用内存 mock，不起真实 Temporal。
 *
 * 挂起持久化边界（契约#4）：数天级挂起 = Temporal Signal/Update 零资源挂起（编排底座，
 * 集成阶段接入）；pipeline.json `needs-review + prevStatus` 由 orc-flow 写入。本包 MVP 用
 * 内存 HumanGatePendingRegistry 作为编排侧登记簿。
 */

import { createHash, randomUUID } from 'node:crypto';
import type { ArtifactRef, HumanGateConfig, HumanGateDecision, TraceEvent } from '@dlc/contracts';
import type { ArtifactStore, HITLOrchestrator, HumanGateRequest, Observability } from '@dlc/contracts-internal';
import {
  buildHumanGateRequest,
  evaluateTimeout,
  interpretDecision,
} from './pure.js';
import type { InterpretDecisionInput, InterpretDecisionResult, TimeoutAction } from './pure.js';
import { HumanGatePendingRegistry, pendingGateKey } from './registry.js';
import type { PendingGateEntry } from './registry.js';

export * from './pure.js';
export * from './registry.js';

export const PACKAGE_NAME = '@dlc/orc-human';
export const PACKAGE_VERSION = '0.1.0';

/** HITLOrchestratorImpl 构造依赖（组合根注入） */
export interface HITLOrchestratorDeps {
  /** 产物契约库：拒绝/打回反馈持久化（F-607 反馈即数据） */
  artifactStore: ArtifactStore;
  /** 观测横切：human-gate TraceEvent 埋点 */
  observability: Observability;
  /** 时钟（默认 Date.now；测试注入固定时钟保证确定性） */
  clock?: () => number;
  /** id 工厂（traceId/spanId，默认 crypto.randomUUID；测试注入确定性 id） */
  idFactory?: () => string;
}

export interface PersistFeedbackInput {
  request: HumanGateRequest;
  decision: HumanGateDecision;
  traceId: string;
}

/**
 * 人工把关编排实现。显式 `implements HITLOrchestrator`（接缝冻结：requestHumanGate 为唯一接口方法；
 * 其余为包内增强 API，供应用层/组合根复用，不改变接缝签名）。
 */
export class HITLOrchestratorImpl implements HITLOrchestrator {
  private readonly artifactStore: ArtifactStore;
  private readonly observability: Observability;
  private readonly clock: () => number;
  private readonly idFactory: () => string;
  private readonly registry = new HumanGatePendingRegistry();

  constructor(deps: HITLOrchestratorDeps) {
    this.artifactStore = deps.artifactStore;
    this.observability = deps.observability;
    this.clock = deps.clock ?? Date.now;
    this.idFactory = deps.idFactory ?? randomUUID;
  }

  // -------------------------------------------------------------------------
  // 接缝实现（I-12）：发起阶段级人工把关挂起
  // -------------------------------------------------------------------------

  /**
   * 登记人工把关挂起请求 + 发起 human-gate TraceEvent。
   * 幂等：同 (projectId, stageId, artifactId) 已挂起 → 直接返回，不重复登记/发事件
   * （防 orc-flow 重复触发堆积）。
   *
   * 注意（AT-3）：本方法只登记挂起 + 发事件，**不写 StageState**；
   * `needs-review + prevStatus` 状态转移由 orc-flow 执行。
   */
  async requestHumanGate(req: HumanGateRequest): Promise<void> {
    const key = pendingGateKey(req.projectId, req.stageId, req.artifactId);
    if (this.registry.get(key)) {
      return; // 已挂起：幂等，不重复登记/发事件
    }
    this.registry.enqueue(req, this.clock());
    await this.emitHumanGateEvent(req);
  }

  private async emitHumanGateEvent(req: HumanGateRequest): Promise<void> {
    const traceId = this.idFactory();
    const event: TraceEvent = {
      traceId,
      spanId: this.idFactory(),
      // TODO(seams): HumanGateRequest 无 traceId/parentSpanId 字段，此处以 trace 根 id 兜底；
      //   建议 seam 增加 traceId（或由调用方注入 span 上下文），使 human-gate span 挂到 stage span 下
      //   （契约#5 span 树：trace → stage → human-gate）。
      parentSpanId: traceId,
      type: 'human-gate',
      stageId: req.stageId,
      status: 'pending',
      channel: 'orchestration',
      timestamp: new Date(this.clock()).toISOString(),
    };
    await this.observability.emit(event);
  }

  // -------------------------------------------------------------------------
  // 增强 API：纯函数便捷入口（委托 src/pure.ts，语义见该文件）
  // -------------------------------------------------------------------------

  /** 从 StageConfig.humanGate + 运行时 stageId/artifactId 派生 HumanGateRequest（blocking 按节点语义默认） */
  buildHumanGateRequest(
    projectId: string,
    stageId: string,
    artifactId: string,
    humanGateConfig: HumanGateConfig,
    reason?: string,
  ): HumanGateRequest {
    return buildHumanGateRequest(projectId, stageId, artifactId, humanGateConfig, reason);
  }

  /** 封装人工决策为写命令 + 决策解释（approve→放行；reject/request-changes→打回循环） */
  interpretDecision(input: InterpretDecisionInput): InterpretDecisionResult {
    return interpretDecision(input);
  }

  /** 超时策略评估（纯函数）：未到阈值 null；到阈值返回 escalate / auto-pass / auto-block */
  evaluateTimeout(policy: HumanGateRequest['timeoutPolicy'], nowMs: number): TimeoutAction | null {
    return evaluateTimeout(policy, nowMs);
  }

  // -------------------------------------------------------------------------
  // 增强 API：挂起登记簿访问（MVP 内存队列）
  // -------------------------------------------------------------------------

  /** 全部挂起登记（FIFO 顺序，含已决） */
  listPending(): PendingGateEntry[] {
    return this.registry.list();
  }

  /** 队首未决条目（最早挂起） */
  peekPending(): PendingGateEntry | undefined {
    return this.registry.peek();
  }

  /** 按 key 取挂起条目 */
  getPending(key: string): PendingGateEntry | undefined {
    return this.registry.get(key);
  }

  /** 决策落地后标记已决（只改登记簿自身状态，不写 StageState） */
  resolvePending(key: string): PendingGateEntry | undefined {
    return this.registry.resolve(key, this.clock());
  }

  /** 未决条数 */
  get pendingCount(): number {
    return this.registry.pendingCount;
  }

  // -------------------------------------------------------------------------
  // 增强 API：拒绝信息持久化（F-607 反馈即数据）
  // -------------------------------------------------------------------------

  /**
   * 打回反馈持久化：reject / request-changes 的 comment 沉淀为产物（经 ArtifactStore.put）；
   * approve 无打回反馈 → 返回 null，不落库。
   * 注意：本方法只写产物契约库，**不写 StageState**（AT-3）。
   */
  async persistDecisionFeedback(input: PersistFeedbackInput): Promise<ArtifactRef | null> {
    const { request, decision, traceId } = input;
    if (decision.decision === 'approve') {
      return null;
    }
    const content = JSON.stringify(
      {
        kind: 'human-gate-feedback',
        projectId: request.projectId,
        stageId: request.stageId,
        artifactId: request.artifactId,
        reason: request.reason,
        decision: decision.decision,
        reviewer: decision.reviewer,
        comment: decision.comment ?? '',
        timestamp: decision.timestamp,
        traceId,
      },
      null,
      2,
    );
    const checksum = createHash('sha256').update(content).digest('hex');
    const ref: ArtifactRef = {
      artifactId: `${request.artifactId}__human-feedback`,
      type: 'doc',
      stage: request.stageId,
      version: '1', // 版本递增由 ArtifactStore.put 幂等覆盖写（checksum）负责
      uri: `dlc://human-feedback/${request.projectId}/${request.stageId}/${request.artifactId}`,
      checksum,
      producedBy: `human:${decision.reviewer}`,
      metaHeader: {
        type: 'human-feedback',
        stage: request.stageId,
        generated_at: new Date(this.clock()).toISOString(),
        contractVersion: '1.0.0',
        // TODO(seams): HumanGateRequest 仅含 artifactId（无版本/类型），血缘 based_on 无法填版本；
        //   集成阶段由调用方传入被审 ArtifactRef（或扩展 seam）以补全血缘。
        based_on: {},
      },
    };
    return this.artifactStore.put({ ref, content });
  }
}
