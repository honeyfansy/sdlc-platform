/**
 * M-XCUT-01 观测横切 — BHS（Behavior Health Score）计算
 *
 * 行业命名对齐（bhs-definition.md 的五项扣分 → 行业命名）：
 *   - planAdherence      语义回退 → Plan Adherence / Loop Detection（对齐 DeepEval AgentLoopDetection；原 Rf）
 *   - toolRepetition     实现回退 → Tool Repetition / Rework（原 Rb）
 *   - toolHallucination  幻觉回退 → Tool-level Hallucination（对齐 RAGAS Faithfulness 语义；原 Rh）
 *   - stepEfficiency     冗余步数 → Step Efficiency（对齐 DeepEval StepEfficiency；原 S）
 *   - tokenAnomaly       token 异常 → Token Usage Anomaly（原 T）
 *
 * 公式：
 *   总分 BHS = 100 - Σ(维度扣分 × 权重)，clamp [0, 100]；
 *   权重**可配置**（computeBhs 第二参数），默认 DEFAULT_BHS_WEIGHTS =
 *   { planAdherence: 15, toolRepetition: 20, toolHallucination: 30, stepEfficiency: 5, tokenAnomaly: 2 }
 *   —— 不写死，试点攒数据后校准；
 *   五独立维度分 = 100 - 该维度扣分次数，各自 clamp [0, 100]（不带权重，独立报 0-100）。
 *
 * 两个层次：
 * 1. computeBhs(inputs, weights?)：纯函数，精确公式（单测直接验公式）；computeDimensions(inputs) 出五独立分。
 * 2. extractBhsInputs(events)：从 TraceEvent 流提取 5 类指标的**简单映射**（MVP 启发式，判定来源见
 *    bhs-definition.md 表格；真实判定（plan 差异度等）留集成阶段）：
 *    - planAdherence     = 同一 stageId 被再次进入的次数（stage-start 重复 = 方案切回 / loop）
 *    - toolRepetition    = stage-end 状态为 FAILED/ERROR 的次数（写了实现又推倒 / rework）
 *    - toolHallucination = tool-call 状态为 error/failed 的次数（调了不存在的 API/配置）
 *    - stepEfficiency    = max(0, 实际步数 - 预估步数)；实际步数 = stage-start 数 + tool-call 数
 *    - tokenAnomaly      = max(0, ceil((总 token - 基线) / 每单位 token))
 *
 * 兼容：旧缩写 rf/rb/rh/s/t 仍可作入参（LegacyBhsInputs，@deprecated），computeBhs/computeDimensions
 * 自动读入，默认权重沿用原 15/20/30/5/2 → 旧的 computeBhs(inputs) 调用结果不变。
 */
import type { TraceEvent } from '@dlc/contracts';

/** 五维度扣分输入（行业命名）。值为「扣分次数/单位」（不是分数）。 */
export interface BhsInputs {
  /** 语义回退次数（Plan Adherence / Loop Detection；旧名 rf） */
  planAdherence: number;
  /** 实现回退次数（Tool Repetition / Rework；旧名 rb） */
  toolRepetition: number;
  /** 幻觉回退次数（Tool-level Hallucination；旧名 rh） */
  toolHallucination: number;
  /** 冗余步数（Step Efficiency；旧名 s） */
  stepEfficiency: number;
  /** token 异常消耗单位（Token Usage Anomaly；旧名 t） */
  tokenAnomaly: number;
}

/** @deprecated 旧缩写 rf/rb/rh/s/t —— 仅向后兼容读入；新代码用 BhsInputs（行业命名）。 */
export interface LegacyBhsInputs {
  /** @deprecated 改用 planAdherence */
  rf: number;
  /** @deprecated 改用 toolRepetition */
  rb: number;
  /** @deprecated 改用 toolHallucination */
  rh: number;
  /** @deprecated 改用 stepEfficiency */
  s: number;
  /** @deprecated 改用 tokenAnomaly */
  t: number;
}

/** 可配置权重：各维度扣分 × 权重；缺省取 DEFAULT_BHS_WEIGHTS（computeBhs 支持部分覆盖）。 */
export interface BhsWeights {
  /** planAdherence 扣分权重（默认 15） */
  planAdherence: number;
  /** toolRepetition 扣分权重（默认 20） */
  toolRepetition: number;
  /** toolHallucination 扣分权重（默认 30） */
  toolHallucination: number;
  /** stepEfficiency 扣分权重（默认 5） */
  stepEfficiency: number;
  /** tokenAnomaly 扣分权重（默认 2） */
  tokenAnomaly: number;
}

/** 默认权重（沿用原 15/20/30/5/2；试点攒数据后校准，不写死）。 */
export const DEFAULT_BHS_WEIGHTS: Readonly<BhsWeights> = {
  planAdherence: 15,
  toolRepetition: 20,
  toolHallucination: 30,
  stepEfficiency: 5,
  tokenAnomaly: 2,
};

/** @deprecated 改用 DEFAULT_BHS_WEIGHTS（0.2 起行业命名）。 */
export const BHS_WEIGHTS: Readonly<BhsWeights> = DEFAULT_BHS_WEIGHTS;

/** 五独立维度分（0-100，不带权重，各自独立）。 */
export interface BhsDimensions {
  /** Plan Adherence 维度健康分 0-100 */
  planAdherence: number;
  /** Tool Repetition 维度健康分 0-100 */
  toolRepetition: number;
  /** Tool-level Hallucination 维度健康分 0-100 */
  toolHallucination: number;
  /** Step Efficiency 维度健康分 0-100 */
  stepEfficiency: number;
  /** Token Usage Anomaly 维度健康分 0-100 */
  tokenAnomaly: number;
}

export interface BhsExtractionOptions {
  /** 预估步数基线；默认 = 去重 stageId 数 + 1 */
  estimatedSteps?: number;
  /** token 基线；默认 0（相对 0 即绝对值） */
  tokenBaseline?: number;
  /** 多少 token 计 1 个异常单位；默认 1000 */
  tokensPerUnit?: number;
}

export interface BhsResult {
  /** 总分 0-100（= 100 - Σ(维度扣分 × 权重)，clamp） */
  score: number;
  /** 五独立维度分 0-100（不带权重，各自独立） */
  dimensions: BhsDimensions;
  /** 五类扣分输入（行业命名） */
  inputs: BhsInputs;
}

/** 规整入参：新字段优先；旧缩写 rf/rb/rh/s/t 兼容读入；缺省/非有限数 → 0。 */
function normalizeInputs(inputs: BhsInputs | LegacyBhsInputs): BhsInputs {
  const toNum = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  if ('planAdherence' in inputs) {
    return {
      planAdherence: toNum(inputs.planAdherence),
      toolRepetition: toNum(inputs.toolRepetition),
      toolHallucination: toNum(inputs.toolHallucination),
      stepEfficiency: toNum(inputs.stepEfficiency),
      tokenAnomaly: toNum(inputs.tokenAnomaly),
    };
  }
  return {
    planAdherence: toNum(inputs.rf),
    toolRepetition: toNum(inputs.rb),
    toolHallucination: toNum(inputs.rh),
    stepEfficiency: toNum(inputs.s),
    tokenAnomaly: toNum(inputs.t),
  };
}

/**
 * BHS 纯函数：总分 0-100，clamp 下限 0。
 * weights 可部分覆盖 DEFAULT_BHS_WEIGHTS（缺省 = 原 15/20/30/5/2，向后兼容）。
 */
export function computeBhs(
  inputs: BhsInputs | LegacyBhsInputs,
  weights: Partial<BhsWeights> = {},
): number {
  const c = normalizeInputs(inputs);
  const w: BhsWeights = { ...DEFAULT_BHS_WEIGHTS, ...weights };
  const raw =
    100 -
    (c.planAdherence * w.planAdherence +
      c.toolRepetition * w.toolRepetition +
      c.toolHallucination * w.toolHallucination +
      c.stepEfficiency * w.stepEfficiency +
      c.tokenAnomaly * w.tokenAnomaly);
  return Math.min(100, Math.max(0, raw));
}

/** 五独立维度分（0-100，不带权重）：dim = clamp(100 - 该维度扣分次数, 0, 100)。 */
export function computeDimensions(inputs: BhsInputs | LegacyBhsInputs): BhsDimensions {
  const c = normalizeInputs(inputs);
  const dim = (count: number): number => Math.min(100, Math.max(0, 100 - count));
  return {
    planAdherence: dim(c.planAdherence),
    toolRepetition: dim(c.toolRepetition),
    toolHallucination: dim(c.toolHallucination),
    stepEfficiency: dim(c.stepEfficiency),
    tokenAnomaly: dim(c.tokenAnomaly),
  };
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
    planAdherence: reEntries,
    toolRepetition: stageEndFailures,
    toolHallucination: toolCallFailures,
    stepEfficiency: Math.max(0, actualSteps - estimatedSteps),
    tokenAnomaly: totalTokens <= tokenBaseline ? 0 : Math.ceil((totalTokens - tokenBaseline) / tokensPerUnit),
  };
}

/** 便捷：提取 + 计算一步到位（总分 + 五独立分 + 输入）。weights 可部分覆盖默认权重。 */
export function computeBhsFromEvents(
  events: TraceEvent[],
  options: BhsExtractionOptions = {},
  weights: Partial<BhsWeights> = {},
): BhsResult {
  const inputs = extractBhsInputs(events, options);
  return { score: computeBhs(inputs, weights), dimensions: computeDimensions(inputs), inputs };
}

function isFailureStatus(status: string | undefined): boolean {
  if (!status) return false;
  const s = status.toUpperCase();
  return s === 'FAILED' || s === 'ERROR' || s === 'FAILURE';
}
