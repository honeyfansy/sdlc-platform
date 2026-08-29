/**
 * @dlc/orc-human — 人工把关纯函数（无副作用，供 orc-flow / 应用层 / HITLOrchestratorImpl 复用）
 *
 * 职责边界（AT-3）：本模块只**产出**"把关请求（HumanGateRequest）/ 决策命令（CommandEnvelope）/
 * 决策解释（explanation）"，**绝不写 StageState** —— 状态转移执行归 orc-flow 的
 * FlowEngine.submitDecision（本包不依赖 orc-flow，见 AT-1 依赖边界）。
 *
 * 三个纯函数：
 *   buildHumanGateRequest : StageConfig.humanGate + 运行时 stageId/artifactId → HumanGateRequest
 *                            （blocking 默认按节点语义：test-case-review=true；dev-verify/doc-archive=false）
 *   interpretDecision     : HumanGateDecision → CommandEnvelope（requestId 内容哈希幂等，AT-5）+ 决策解释
 *   evaluateTimeout       : timeoutPolicy + 流逝毫秒 → escalate / auto-pass / auto-block / null（未到阈值）
 */

import { createHash } from 'node:crypto';
import { assertRequestId } from '@dlc/contracts';
import type { CommandEnvelope, HumanGateConfig, HumanGateDecision } from '@dlc/contracts';
import type { HumanGateRequest } from '@dlc/contracts-internal';

// ---------------------------------------------------------------------------
// 常量与派生类型
// ---------------------------------------------------------------------------

/** 超时动作（契约#4 timeoutPolicy.action） */
export type TimeoutAction = 'escalate' | 'auto-pass' | 'auto-block';

/** 人工把关节点语义（HumanGateConfig.nodes 枚举） */
export type HumanGateNodeKind = 'dev-verify' | 'doc-archive' | 'test-case-review';

/** 未配置 timeoutPolicy 时的默认：24h 后 escalate 升级（不自动放行/阻断，最保守） */
export const DEFAULT_HUMAN_GATE_TIMEOUT_AFTER_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_HUMAN_GATE_TIMEOUT_ACTION: TimeoutAction = 'escalate';

/** 未配置 reviewerRoles 时透传空数组（不做角色虚构，路由决策交给上层/应用层） */
export const DEFAULT_REVIEWER_ROLES: readonly string[] = [];

/** 默认 reason（调用方未给理由时） */
export const DEFAULT_HUMAN_GATE_REASON_PREFIX = '人工把关';

// ---------------------------------------------------------------------------
// buildHumanGateRequest —— 把关请求构建（纯派生，无 I/O）
// ---------------------------------------------------------------------------

/**
 * blocking 默认值按节点语义（契约#4 / F-503 统一表达）：
 *   - test-case-review → true（用例 review 必须阻断式打回循环，§2.1a 例外，不豁免）
 *   - dev-verify / doc-archive / 未知节点 → false（默认宽松：仅标记，不阻断流转）
 * 配置显式 blocking 时以配置为准（可配置为严格档）。
 */
export function semanticBlockingDefault(stageId: string): boolean {
  return stageId === 'test-case-review';
}

export interface BuildHumanGateRequestInput {
  projectId: string;
  stageId: string;
  artifactId: string;
  humanGateConfig: HumanGateConfig;
  reason?: string;
}

/**
 * 从 StageConfig.humanGate + 运行时 stageId/artifactId 派生 HumanGateRequest。
 * reviewerRoles / timeoutPolicy 透传；blocking 取配置 ?? 节点语义默认。
 * reason 缺省时给默认文案（上层总是可覆盖）。
 */
export function buildHumanGateRequest(
  projectId: string,
  stageId: string,
  artifactId: string,
  humanGateConfig: HumanGateConfig,
  reason?: string,
): HumanGateRequest {
  const blocking = humanGateConfig.blocking ?? semanticBlockingDefault(stageId);
  const reviewerRoles = humanGateConfig.reviewerRoles ?? [...DEFAULT_REVIEWER_ROLES];
  const timeoutPolicy = humanGateConfig.timeoutPolicy ?? {
    after: DEFAULT_HUMAN_GATE_TIMEOUT_AFTER_MS,
    action: DEFAULT_HUMAN_GATE_TIMEOUT_ACTION,
  };
  return {
    projectId,
    stageId,
    artifactId,
    reviewerRoles,
    reason: reason ?? `${DEFAULT_HUMAN_GATE_REASON_PREFIX}：${stageId}`,
    timeoutPolicy,
    blocking,
  };
}

// ---------------------------------------------------------------------------
// interpretDecision —— 决策命令封装（命令模式）+ 决策解释
// ---------------------------------------------------------------------------

export interface InterpretDecisionInput {
  /** 发起该把关请求的 HumanGateRequest（提供 projectId/stageId 上下文） */
  request: HumanGateRequest;
  /** 人工决策（契约#4：approve / reject / request-changes） */
  decision: HumanGateDecision;
  traceId: string;
}

export interface InterpretDecisionResult {
  /**
   * FR-01 写命令信封。requestId = 内容哈希（不含 timestamp）→ 同内容决策幂等去重；
   * 真正的状态转移由 orc-flow FlowEngine.submitDecision 执行，本方法只产出命令。
   */
  envelope: CommandEnvelope;
  /** 决策解释：approve → 放行；reject / request-changes → 打回循环 */
  explanation: string;
  /** true = 打回循环（reject / request-changes）；false = 放行（approve） */
  loopback: boolean;
}

const ACTION_BY_DECISION: Record<HumanGateDecision['decision'], CommandEnvelope['action']> = {
  approve: 'approve',
  reject: 'reject',
  'request-changes': 'request-changes',
};

/**
 * FR-01 幂等 requestId：内容哈希 sha256(projectId|stageId|action|reviewer|comment)[:32]。
 * 不含 timestamp（FR-01 定案）：同内容决策重复提交 → 同 requestId → orc-flow 幂等去重。
 */
export function buildEnvelopeRequestId(parts: {
  projectId: string;
  stageId: string;
  action: CommandEnvelope['action'];
  reviewer: string;
  comment?: string;
}): string {
  const digest = createHash('sha256')
    .update([parts.projectId, parts.stageId, parts.action, parts.reviewer, parts.comment ?? ''].join('|'))
    .digest('hex');
  return digest.slice(0, 32);
}

/** 决策 → 命令 action 映射（approve→approve；reject→reject；request-changes→request-changes） */
export function decisionToCommandAction(decision: HumanGateDecision['decision']): CommandEnvelope['action'] {
  return ACTION_BY_DECISION[decision];
}

/** 决策解释文本：approve → 放行；reject/request-changes → 打回循环（含 reviewer/comment） */
export function describeDecision(
  request: HumanGateRequest,
  decision: HumanGateDecision,
  loopback: boolean,
): string {
  const verb = loopback ? '打回循环' : '放行';
  const comment = decision.comment ? `，comment=${decision.comment}` : '';
  return `${decision.decision}：${verb} ${request.stageId}（reviewer=${decision.reviewer}${comment}）`;
}

/**
 * 封装人工决策为自包含写命令（命令模式）。
 * - approve            → action='approve'，loopback=false（放行，恢复 prevStatus 由 orc-flow 执行）
 * - reject             → action='reject'，loopback=true（打回循环）
 * - request-changes    → action='request-changes'，loopback=true（打回循环）
 * - requestId 幂等（内容哈希，不含 timestamp）；AT-5 运行时断言防呆。
 */
export function interpretDecision(input: InterpretDecisionInput): InterpretDecisionResult {
  const { request, decision, traceId } = input;
  const action = decisionToCommandAction(decision.decision);
  const loopback = decision.decision !== 'approve';
  const requestId = buildEnvelopeRequestId({
    projectId: request.projectId,
    stageId: request.stageId,
    action,
    reviewer: decision.reviewer,
    comment: decision.comment,
  });
  const envelope: CommandEnvelope = {
    requestId,
    traceId,
    projectId: request.projectId,
    stageId: request.stageId,
    action,
    actor: decision.reviewer,
    payload: {
      artifactId: request.artifactId,
      reason: request.reason,
      reviewer: decision.reviewer,
      comment: decision.comment,
    },
    timestamp: decision.timestamp,
  };
  // AT-5 运行时防线：写命令必须携带合法 requestId（32 位十六进制内容哈希），非法即刻抛错。
  // （传 requestId 切片而非整个 envelope：CommandEnvelope 接口无索引签名，直接传会类型报错）
  assertRequestId(
    { requestId: envelope.requestId, action: envelope.action },
    `interpretDecision(${request.stageId})`,
  );
  return { envelope, explanation: describeDecision(request, decision, loopback), loopback };
}

// ---------------------------------------------------------------------------
// evaluateTimeout —— 超时策略评估（纯函数，供 orc-flow 在挂起超时时调用）
// ---------------------------------------------------------------------------

export type HumanGateTimeoutPolicy = HumanGateRequest['timeoutPolicy'];

/**
 * 超时策略评估：未到阈值 → null（无动作）；达到阈值 → 返回策略动作（三选一）。
 *
 * 语义定案（本实现；见 REPORT.md 问题记录）：
 *   - `policy.after` = 相对超时时长（ms，自挂起登记起算）
 *   - `nowMs` = 自挂起登记起**流逝**的毫秒数（调用方以 `Date.now() - createdAt` 传入）
 * 边界：nowMs === after 视为已超时；after=0 恒超时（与 schema `minimum: 0` 一致）。
 *
 * // TODO(seams): seams.HumanGateRequest.timeoutPolicy.after 未注明"绝对截止 vs 相对时长"，
 * //   本实现按相对时长 + 调用方传流逝值定案；若产品语义为绝对截止，需 seam 补充 createdAt 字段。
 */
export function evaluateTimeout(policy: HumanGateTimeoutPolicy, nowMs: number): TimeoutAction | null {
  if (nowMs >= policy.after) {
    return policy.action;
  }
  return null;
}
