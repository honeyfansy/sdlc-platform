/**
 * M-XCUT-01 观测横切 — BHS（Behavior Health Score）计算
 *
 * 公式（bhs-definition.md）：
 *   BHS = 100 - (Rf*15 + Rb*20 + Rh*30 + S*5 + T*2)，clamp 到 [0, 100]。
 *
 * 两个层次：
 * 1. computeBhs(inputs)：纯函数，精确公式（单测直接验公式）。
 * 2. extractBhsInputs(events)：从 TraceEvent 流提取 5 类指标的**简单映射**（MVP 启发式，
 *    判定来源见 bhs-definition.md 表格；真实判定（plan 差异度等）留集成阶段）：
 *    - Rf（语义回退）  = 同一 stageId 被再次进入的次数（stage-start 重复 = 方案切回）
 *    - Rb（实现回退）  = stage-end 状态为 FAILED/ERROR 的次数（写了实现又推倒）
 *    - Rh（幻觉回退）  = tool-call 状态为 error/failed 的次数（调了不存在的 API/配置）
 *    - S（冗余步数）   = max(0, 实际步数 - 预估步数)；实际步数 = stage-start 数 + tool-call 数
 *    - T（token 异常） = max(0, ceil((总 token - 基线) / 每单位 token))
 */
import type { TraceEvent } from '@dlc/contracts';

export interface BhsInputs {
  /** Rf — 语义回退（-15/次） */
  rf: number;
  /** Rb — 实现回退（-20/次） */
  rb: number;
  /** Rh — 幻觉回退（-30/次） */
  rh: number;
  /** S — 冗余步数（-5/步） */
  s: number;
  /** T — token 异常消耗单位（-2/单位） */
  t: number;
}

export const BHS_WEIGHTS = { rf: 15, rb: 20, rh: 30, s: 5, t: 2 } as const;

export interface BhsExtractionOptions {
  /** 预估步数基线；默认 = 去重 stageId 数 + 1 */
  estimatedSteps?: number;
  /** token 基线；默认 0（相对 0 即绝对值） */
  tokenBaseline?: number;
  /** 多少 token 计 1 个异常单位；默认 1000 */
  tokensPerUnit?: number;
}

export interface BhsResult {
  score: number;
  inputs: BhsInputs;
}

/** BHS 纯函数：0-100，扣分 clamp 到下限 0 */
export function computeBhs(inputs: BhsInputs): number {
  const raw =
    100 -
    (inputs.rf * BHS_WEIGHTS.rf +
      inputs.rb * BHS_WEIGHTS.rb +
      inputs.rh * BHS_WEIGHTS.rh +
      inputs.s * BHS_WEIGHTS.s +
      inputs.t * BHS_WEIGHTS.t);
  return Math.min(100, Math.max(0, raw));
}

/** 从 TraceEvent 流提取 5 类 BHS 指标（MVP 简单映射，启发式见文件头） */
export function extractBhsInputs(events: TraceEvent[], options: BhsExtractionOptions = {}): BhsInputs {
  const stageStarts = new Map<string, number>();
  let stageEndFailures = 0;
  let toolCalls = 0;
  let toolCallFailures = 0;
  let totalTokens = 0;

  for (const event of events) {
    if (event.metrics?.tokens) totalTokens += event.metrics.tokens;
    switch (event.type) {
      case 'stage-start': {
        const stageId = event.stageId ?? '';
        stageStarts.set(stageId, (stageStarts.get(stageId) ?? 0) + 1);
        break;
      }
      case 'stage-end': {
        if (isFailureStatus(event.status)) stageEndFailures += 1;
        break;
      }
      case 'tool-call': {
        toolCalls += 1;
        if (isFailureStatus(event.status)) toolCallFailures += 1;
        break;
      }
      default:
        break;
    }
  }

  const distinctStages = stageStarts.size;
  const reEntries = [...stageStarts.values()].reduce((acc, count) => acc + Math.max(0, count - 1), 0);
  const actualSteps =
    [...stageStarts.values()].reduce((acc, count) => acc + count, 0) + toolCalls;
  const estimatedSteps = options.estimatedSteps ?? Math.max(1, distinctStages + 1);
  const tokenBaseline = options.tokenBaseline ?? 0;
  const tokensPerUnit = options.tokensPerUnit ?? 1000;

  return {
    rf: reEntries,
    rb: stageEndFailures,
    rh: toolCallFailures,
    s: Math.max(0, actualSteps - estimatedSteps),
    t: totalTokens <= tokenBaseline ? 0 : Math.ceil((totalTokens - tokenBaseline) / tokensPerUnit),
  };
}

/** 便捷：提取 + 计算一步到位 */
export function computeBhsFromEvents(events: TraceEvent[], options: BhsExtractionOptions = {}): BhsResult {
  const inputs = extractBhsInputs(events, options);
  return { score: computeBhs(inputs), inputs };
}

function isFailureStatus(status: string | undefined): boolean {
  if (!status) return false;
  const s = status.toUpperCase();
  return s === 'FAILED' || s === 'ERROR' || s === 'FAILURE';
}
