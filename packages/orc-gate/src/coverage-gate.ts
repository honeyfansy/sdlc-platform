/**
 * @dlc/orc-gate — B1 覆盖率门禁：report-only 门禁判定（L2 确定性，V1 不阻断）。
 *
 * 语义（覆盖率门禁-最终方案-20260828 §二/§三）：
 * - 双条件（机制 6，防"小需求 100% 大需求 0%"平均稀释）：
 *   ① 总量覆盖率 ≥ 门禁线（默认 80%）
 *   ② 每个需求（den>0）覆盖率 ≥ 单需求下限（默认 60%）
 * - report-only（V1，blockMode=false）：未达标 → decision='flag'（不阻断流转，
 *   看板标红 + 入监控，先观察 AI 实际水平）
 * - blockMode=true（V2 转阻断）：未达标 → decision='block'（打回补用例）
 * - decidedBy 恒为 'l2'：覆盖率是确定性 L2 检查（非 L3），与 L3 shadow 机制无关
 * - 未达标项（gateViolations）写入 GateReport.l2.violations：
 *   低于门禁线说明 + 低于单需求下限的需求 + 未覆盖 AC 清单（按需求分组）
 * - 未覆盖 AC 清单同时作为「待办列表」输出（从红绿灯变待办列表，方案 §三.7）：
 *   门禁通过但未达 100% 目标时，uncovered 仍随 summary 输出供下一轮增量生成回流
 *
 * 纯函数，确定性：同一输入 → 同一判定。阈值全部参数化（默认 80/60），不硬编码。
 */

/** 总量门禁线（默认值，百分比 0-100）：目标 100%，低于此线未达标 */
export const DEFAULT_GATE_LINE = 80;
/** 单需求下限（默认值，百分比 0-100）：每需求 ≥ 此值，防平均稀释 */
export const DEFAULT_PER_REQUIREMENT_FLOOR = 60;

/** 覆盖率门禁参数（全部可配，默认 80/60/report-only） */
export interface CoverageGateParams {
  /** 总量门禁线（百分比 0-100），默认 80 */
  gateLine?: number;
  /** 单需求下限（百分比 0-100），默认 60 */
  perRequirementFloor?: number;
  /** true = 低于门禁线 → decision='block'（V2 转阻断）；默认 false = report-only（最多 flag） */
  blockMode?: boolean;
}

/** 覆盖率门禁输入（computeCoverage 输出 + 溯源版本） */
export interface CoverageGateInput {
  /** AC 基线版本（快照 version，写入报告便于 Dashboard 溯源分母） */
  acVersion?: string;
  /** 分子：已映射 AC 数（计划级） */
  covFront: number;
  /** 分母：可测 AC 总数 */
  covTotal: number;
  /** 按需求分组（den>0 才参与单需求下限判定） */
  byRequirement: Record<string, { num: number; den: number }>;
  /** 未覆盖 AC 清单（按需求分组） */
  uncovered: string[];
}

/** 覆盖率汇总（写入 GateReport.l2.coverage，机器可读；acVersion/分子分母/未覆盖清单供 Dashboard） */
export interface CoverageSummary {
  acVersion: string;
  covFront: number;
  covTotal: number;
  /** 总量覆盖率百分比（covTotal=0 → 100，空分母无未覆盖可言）；保留 1 位小数 */
  percentage: number;
  gateLine: number;
  perRequirementFloor: number;
  /** 低于单需求下限的需求 id 列表（已排序） */
  belowFloorRequirements: string[];
  /** 未覆盖 AC 清单（按需求分组） */
  uncovered: string[];
}

/** 覆盖率门禁判定结果 */
export interface CoverageGateResult {
  decision: 'pass' | 'flag' | 'block';
  decidedBy: 'l2';
  /**
   * 未达标项（低于门禁线说明 + 低于单需求下限的需求），门禁通过时为空数组；
   * 由 L2 规则 ac-mapping-coverage 写入 GateReport.l2.violations
   */
  gateViolations: string[];
  /** 未覆盖 AC 清单（按需求分组）——待办列表，门禁通过但未达 100% 目标时也输出 */
  uncovered: string[];
  coverage: CoverageSummary;
}

/** 百分比格式化：保留 1 位小数（比较判定用未舍入原值，展示才舍入，避免"舍入通过"） */
function pct(n: number): string {
  return `${Math.round(n * 10) / 10}%`;
}

/**
 * report-only 门禁判定：纯函数，确定性。
 *
 * 判定规则：
 * - 达标 = 总量 ≥ gateLine 且 无需求低于 perRequirementFloor（双条件）
 * - 达标 → decision='pass'；未达标 → blockMode ? 'block' : 'flag'（V1 report-only 不阻断）
 * - covTotal=0（无可测 AC）→ 空分母按 100% 达标（无未覆盖可言），由基线质量闸另行把关
 */
export function evaluateCoverageGate(
  input: CoverageGateInput,
  params?: CoverageGateParams,
): CoverageGateResult {
  const gateLine = params?.gateLine ?? DEFAULT_GATE_LINE;
  const floor = params?.perRequirementFloor ?? DEFAULT_PER_REQUIREMENT_FLOOR;
  const blockMode = params?.blockMode ?? false;

  const percentage = input.covTotal === 0 ? 100 : (input.covFront / input.covTotal) * 100;

  const gateViolations: string[] = [];
  const belowFloor: string[] = [];

  // 双条件②：单需求下限（den>0 才参与判定）
  for (const [reqId, g] of Object.entries(input.byRequirement)) {
    if (g.den <= 0) continue;
    const reqPct = (g.num / g.den) * 100;
    if (reqPct < floor) {
      belowFloor.push(reqId);
      gateViolations.push(
        `需求 '${reqId}' AC 覆盖率 ${pct(reqPct)}（${g.num}/${g.den}）低于单需求下限 ${floor}%`,
      );
    }
  }
  belowFloor.sort();

  // 双条件①：总量门禁线
  if (percentage < gateLine) {
    gateViolations.unshift(
      `AC 映射覆盖率 ${pct(percentage)}（${input.covFront}/${input.covTotal}）低于门禁线 ${gateLine}%`,
    );
  }

  const passed = percentage >= gateLine && belowFloor.length === 0;
  const decision: CoverageGateResult['decision'] = passed ? 'pass' : blockMode ? 'block' : 'flag';

  const coverage: CoverageSummary = {
    acVersion: input.acVersion ?? '',
    covFront: input.covFront,
    covTotal: input.covTotal,
    percentage: Math.round(percentage * 10) / 10,
    gateLine,
    perRequirementFloor: floor,
    belowFloorRequirements: belowFloor,
    uncovered: [...input.uncovered],
  };

  return {
    decision,
    decidedBy: 'l2',
    gateViolations,
    uncovered: [...input.uncovered],
    coverage,
  };
}
