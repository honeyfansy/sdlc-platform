/**
 * 审批/重跑命令 API 封装（M-APP-02 写侧窄入口：decisions + retry）。
 * FR-01：写命令统一 requestId 幂等信封（32 位十六进制）。
 */
import dlcRequest from '@/utils/request';
import type { OkResult, RetryStageSignal, SubmitDecisionInput } from './typings';

/**
 * 生成 32 位十六进制 requestId（16 字节随机，crypto.getRandomValues；
 * 无 Web Crypto 时降级 Math.random —— 仅影响幂等碰撞概率，不阻塞页面）。
 */
export function generateRequestId(): string {
  const bytes = new Uint8Array(16);
  const cryptoObj: Crypto | undefined =
    typeof crypto !== 'undefined' ? crypto : undefined;
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** POST /api/v1/stages/:stageId/decisions → { ok: true } */
export function submitDecision(input: SubmitDecisionInput): Promise<OkResult> {
  return dlcRequest<OkResult>(
    `/api/v1/stages/${encodeURIComponent(input.stageId)}/decisions`,
    { method: 'POST', data: input },
  );
}

/** POST /api/v1/stages/:stageId/retry → { ok: true } */
export function retryStage(signal: RetryStageSignal): Promise<OkResult> {
  return dlcRequest<OkResult>(
    `/api/v1/stages/${encodeURIComponent(signal.stageId)}/retry`,
    { method: 'POST', data: signal },
  );
}
