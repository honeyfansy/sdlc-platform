/**
 * @dlc/api 测试共享工具（确定性 StageResult / requestId / ArtifactRef）。
 */
import { createHash } from 'node:crypto';
import type { ArtifactRef, HumanGateDecision, StageResult } from '@dlc/contracts';

/** 确定性失败结果（retryStage 前置：阶段落 failed）。 */
export function failedResult(stageId: string, code = 'EXEC_FAILED', reason = '执行异常'): StageResult {
  return {
    status: 'FAILED',
    artifacts: [],
    failure: { code, reason, retryable: true },
    metrics: { tokens: 0, durationMs: 0, retries: 0 },
  };
}

/** 确定性门禁拦截结果（GATE_BLOCKED 与 FAILED 严格分离 QC-05）。 */
export function gateBlockedResult(stageId: string): StageResult {
  return {
    status: 'GATE_BLOCKED',
    artifacts: [],
    failure: { code: 'GATE_BLOCKED', reason: 'L1 规范打回', retryable: true },
    metrics: { tokens: 0, durationMs: 0, retries: 0 },
  };
}

/** 32 位十六进制 requestId（AT-5 FR-01：内容哈希 sha256(...)[:32]；确定性，同 seed 同值）。 */
export function rid(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 32);
}

/** 合法 ArtifactRef（POST /api/v1/artifacts 用；checksum 由 put 实算覆盖）。 */
export function makeArtifactRef(artifactId = 'req-primary'): ArtifactRef {
  return {
    artifactId,
    type: 'req-doc',
    stage: 'requirement',
    version: 'v1',
    uri: `artifacts/demo-1/requirement/${artifactId}@v1.json`,
    checksum: 'ignored',
    producedBy: 'mock',
    metaHeader: {
      type: 'req-doc',
      stage: 'requirement',
      generated_at: '2026-01-01T00:00:00.000Z',
      contractVersion: '1.0.0',
      based_on: {},
    },
  };
}

/** 决策请求体（SubmitDecisionInput）。 */
export function decisionBody(
  projectId: string,
  stageId: string,
  decision: HumanGateDecision['decision'],
  opts: { requestId?: string; reviewer?: string; comment?: string } = {},
): {
  requestId: string;
  projectId: string;
  stageId: string;
  decision: HumanGateDecision;
} {
  return {
    requestId: opts.requestId ?? rid(decision),
    projectId,
    stageId,
    decision: {
      decision,
      reviewer: opts.reviewer ?? 'u1',
      comment: opts.comment,
      timestamp: '2026-01-01T00:00:00.000Z',
    },
  };
}

/** sha256 hex（与 ArtifactStoreImpl.put 实算一致）。 */
export function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}
