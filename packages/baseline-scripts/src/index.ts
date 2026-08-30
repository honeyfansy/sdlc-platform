/**
 * @dlc/baseline-scripts — 度量基线实物化（WBS 2.4）。
 *
 * 基线（baseline）存为可复算文件，随时能重算同口径数字；基线三选一：
 *   A 历史缺陷库回溯（优先）
 *   B 人工快照 ≥2 周
 *   C 首双周显式基线（标"混合"）
 *
 * 本文件全部为确定性纯函数（无 I/O、无副作用，可单测）：
 *  - pickBaselineStrategy     基线三选一自动计算
 *  - computeTraceabilityScore Traceability 度量（traceable/total 百分比）
 *  - computeDefectLeakage     缺陷泄漏率（postRelease/total 百分比）
 *  - baselineGrade            相对自身基线的前后对比（delta / improved / deltaPct）
 *  - buildBaselineFile        三选一结果 + 度量快照 → 可复算 BaselineFile（JSON 形状）
 *
 * 叶子包：deps 仅 @dlc/contracts（AT-1 边界），本实现纯 TS 自包含，未 import
 * 任何 @dlc/*（含 contracts）——消费方按需接入契约类型即可。
 */

// ---------------------------------------------------------------------------
// 基线三选一
// ---------------------------------------------------------------------------

/** 基线策略三选一：A 历史缺陷库回溯优先 / B 人工快照≥2周 / C 首双周显式基线（混合） */
export type BaselineStrategy = 'A' | 'B' | 'C';

export interface PickBaselineStrategyInput {
  /** 是否存在可回溯的历史缺陷库（命中则 A 优先） */
  hasHistoricalDefects: boolean;
  /** 是否存在 ≥2 周的人工快照（A 未命中时走 B） */
  hasManualSnapshot: boolean;
}

/** 基线三选一自动计算：A 历史缺陷库回溯优先 → B 人工快照≥2周 → C 皆无→首双周显式基线标"混合" */
export function pickBaselineStrategy(input: PickBaselineStrategyInput): BaselineStrategy {
  if (input.hasHistoricalDefects) return 'A'; // A：历史缺陷库回溯优先
  if (input.hasManualSnapshot) return 'B'; // B：人工快照 ≥2 周
  return 'C'; // C：皆无 → 首双周显式基线，标"混合"
}

/** 策略 → 中文标签 */
export const BASELINE_STRATEGY_LABELS: Record<BaselineStrategy, string> = {
  A: '历史缺陷库回溯',
  B: '人工快照（≥2周）',
  C: '首双周显式基线（混合）',
};

/** 策略 → note 文案：A/B 为正常基线，C 显式标注"混合基线" */
export function baselineNote(strategy: BaselineStrategy): string {
  if (strategy === 'A') {
    return '基线三选一自动计算：命中 A——历史缺陷库回溯优先（可复算快照，同口径可重算）';
  }
  if (strategy === 'B') {
    return '基线三选一自动计算：命中 B——人工快照≥2周（可复算快照，同口径可重算）';
  }
  return '基线三选一自动计算：命中 C——首双周显式基线：混合基线（可复算快照，同口径可重算）';
}

// ---------------------------------------------------------------------------
// 度量公式
// ---------------------------------------------------------------------------

export interface TraceabilityInput {
  totalRequirements: number;
  traceableArtifacts: number;
}

/**
 * Traceability 度量：traceable/total。比率先 clamp 到 [0,1]（防除零/越界），
 * 输出百分比（0-100）。total ≤ 0 → 0；traceable > total → 100。
 */
export function computeTraceabilityScore(input: TraceabilityInput): number {
  const { totalRequirements, traceableArtifacts } = input;
  if (totalRequirements <= 0) return 0;
  const ratio = Math.min(1, Math.max(0, traceableArtifacts / totalRequirements));
  return ratio * 100;
}

export interface DefectLeakageInput {
  postReleaseDefects: number;
  totalDefects: number;
}

/**
 * 缺陷泄漏率：postRelease/total 百分比（0-100，防御性 clamp；total ≤ 0 → 0）。
 * 泄漏率下降 = 改善（供 baselineGrade 判定 improved）。
 */
export function computeDefectLeakage(input: DefectLeakageInput): number {
  const { postReleaseDefects, totalDefects } = input;
  if (totalDefects <= 0) return 0;
  const ratio = Math.min(1, Math.max(0, postReleaseDefects / totalDefects));
  return ratio * 100;
}

export interface BaselineMetric {
  current: number;
  baseline: number;
}

export interface BaselineGrade {
  /** 前后差 = current - baseline */
  delta: number;
  /** 改善 = delta < 0（如缺陷泄漏下降即改善） */
  improved: boolean;
  /** 相对自身基线变化百分比 = (delta / baseline) * 100；baseline = 0 时取 0（除零守卫） */
  deltaPct: number;
}

/** 相对自身基线的前后对比：delta=current-baseline；deltaPct=(delta/baseline)*100；improved=delta<0 */
export function baselineGrade(metric: BaselineMetric): BaselineGrade {
  const { current, baseline } = metric;
  const delta = current - baseline;
  const deltaPct = baseline === 0 ? 0 : (delta / baseline) * 100;
  return { delta, improved: delta < 0, deltaPct };
}

// ---------------------------------------------------------------------------
// 基线文件物化（可复算 JSON 形状）
// ---------------------------------------------------------------------------

export interface BaselineFile {
  /** 基线策略三选一（A/B/C） */
  strategy: BaselineStrategy;
  /** 策略中文标签 */
  strategyLabel: string;
  /** 快照生成时间（ISO 8601；可注入以便确定性重算） */
  generatedAt: string;
  /** 度量快照：{ <metricName>: <value> }，如 traceability / defectLeakage */
  metrics: Record<string, number>;
  /** 说明：A/B 为正常基线，C 显式标注"混合基线" */
  note: string;
}

export interface BaselineFileInput {
  /** 三选一自动计算输入：是否有可回溯的历史缺陷库（A 优先） */
  hasHistoricalDefects: boolean;
  /** 三选一自动计算输入：是否有 ≥2 周的人工快照（B） */
  hasManualSnapshot: boolean;
  /** 度量快照（原样物化，内部做拷贝） */
  metrics: Record<string, number>;
  /** 快照生成时间；缺省取当前时间（注入以便确定性单测） */
  generatedAt?: string;
}

/** 基线三选一自动计算 + 度量快照 → 可复算 BaselineFile（物化为 JSON 形状） */
export function buildBaselineFile(input: BaselineFileInput): BaselineFile {
  return materialize(pickBaselineStrategy(input), input.metrics, input.generatedAt);
}

export interface BaselineFileStrategyInput {
  /** 显式指定策略（CLI --strategy 路径，跳过自动计算） */
  strategy: BaselineStrategy;
  /** 度量快照（原样物化，内部做拷贝） */
  metrics: Record<string, number>;
  /** 快照生成时间；缺省取当前时间 */
  generatedAt?: string;
}

/** 显式指定策略物化 BaselineFile（供 CLI 等显式三选一入口使用） */
export function buildBaselineFileFromStrategy(input: BaselineFileStrategyInput): BaselineFile {
  return materialize(input.strategy, input.metrics, input.generatedAt);
}

function materialize(
  strategy: BaselineStrategy,
  metrics: Record<string, number>,
  generatedAt?: string,
): BaselineFile {
  return {
    strategy,
    strategyLabel: BASELINE_STRATEGY_LABELS[strategy],
    generatedAt: generatedAt ?? new Date().toISOString(),
    metrics: { ...metrics },
    note: baselineNote(strategy),
  };
}
