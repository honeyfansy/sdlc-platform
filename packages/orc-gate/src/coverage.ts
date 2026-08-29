/**
 * @dlc/orc-gate — B1 覆盖率门禁：AC 基线结构 + 用例计划完整度（AC 映射率）纯函数。
 *
 * 指标正名（覆盖率门禁-最终方案-20260828 §一）：本指标不叫"覆盖率"，
 * 而是"用例计划完整度（AC 映射率）"——测的是「该测的写了没」（测试前门禁），
 * 与执行率（写了真的跑没）/通过率（跑了过没过）接力，互不冒充。
 *
 * 口径（方案 §二/§三）：
 * - 分母 = 冻结 AC 总数中 testable=true 的条目（testable=false 不计分母，标灰展示）
 * - 分子 = 被 ≥1 条「已 review」用例映射的 AC 数（计划级，不含执行结果）
 * - 单用例映射 AC 上限 ≤3（防"万能用例"）：超限映射整体不计入分子，
 *   由 L2 规则 ac-mapping-coverage 另行报违规
 * - 引用完整性：映射指向冻结基线之外的 AC 忽略（L1 另有引用完整性校验）
 *
 * 本模块只算数值（分子/分母/分组/未覆盖清单），不做门禁判定（判定在 coverage-gate.ts）；
 * 阈值（门禁线/单需求下限）不在此硬编码，由 coverage-gate.ts 的参数承载（默认 80/60）。
 * 纯函数：同一输入 → 同一输出，确定性（L2 检查，非 L3）。
 */

/** 单用例映射 AC 上限（防"万能用例"稀释覆盖真实性，方案 §三.4） */
export const MAX_ACS_PER_TEST_CASE = 3;

/** AC 可测类型标签（方案 §三.2：冻结时强制携带；无标签/不可测不计分母） */
export type AcTag = 'positive' | 'negative' | 'boundary' | 'performance' | 'manual';

/** 单条冻结 AC（验收标准条目） */
export interface AcItem {
  id: string;
  text: string;
  requirementId: string;
  tag: AcTag;
  /** 可测性标记：false 不计分母（标灰展示），也不进入未覆盖清单 */
  testable: boolean;
}

/** AC 冻结基线快照（Claim Check：pipeline.json 只存指针 + checksum，内容在 ArtifactStore） */
export interface AcBaseline {
  version: string;
  frozen: true;
  checksum: string;
  acs: AcItem[];
}

/** 单条用例→AC 映射（已过 review 才计入分子） */
export interface AcMappingEntry {
  testCaseId: string;
  acIds: string[];
  reviewed: boolean;
}

/** 用例→AC 映射文档（SK-04 用例的 maps_to 唯一映射源） */
export interface AcMapping {
  mappings: AcMappingEntry[];
}

/** computeCoverage 输出：分子/分母/按需求分组/未覆盖 AC 清单 */
export interface CoverageResult {
  /** 分子：被 ≥1 条已 review 用例映射的 AC 数（计划级前端覆盖率分子） */
  covFront: number;
  /** 分母：冻结 AC 中 testable=true 的条目数 */
  covTotal: number;
  /** 按需求分组（只含 den>0 的需求；testable=false 的 AC 不计入任何分母） */
  byRequirement: Record<string, { num: number; den: number }>;
  /**
   * 未覆盖 AC 清单（testable=true 且未被任何已 review 用例映射），按需求分组：
   * `[REQ-001] AC-001: <text>`（需求 id 排序、组内保持基线顺序，确定性输出）
   */
  uncovered: string[];
}

/** 形状守卫：未知内容是否为合法 AcItem（供 ArtifactStore 内容识别） */
export function isAcItem(x: unknown): x is AcItem {
  if (typeof x !== 'object' || x === null) return false;
  const o = x as Record<string, unknown>;
  return (
    typeof o.id === 'string' &&
    typeof o.text === 'string' &&
    typeof o.requirementId === 'string' &&
    (o.tag === 'positive' || o.tag === 'negative' || o.tag === 'boundary' ||
      o.tag === 'performance' || o.tag === 'manual') &&
    typeof o.testable === 'boolean'
  );
}

/** 形状守卫：未知内容是否为 AcBaseline（frozen 必须为 true，冻结标志由 L1 冻结流程写入） */
export function isAcBaseline(x: unknown): x is AcBaseline {
  if (typeof x !== 'object' || x === null) return false;
  const o = x as Record<string, unknown>;
  return (
    typeof o.version === 'string' &&
    o.version.length > 0 &&
    o.frozen === true &&
    typeof o.checksum === 'string' &&
    o.checksum.length > 0 &&
    Array.isArray(o.acs) &&
    o.acs.every((a) => isAcItem(a))
  );
}

/** 形状守卫：未知内容是否为 AcMapping */
export function isAcMapping(x: unknown): x is AcMapping {
  if (typeof x !== 'object' || x === null) return false;
  const o = x as Record<string, unknown>;
  if (!Array.isArray(o.mappings)) return false;
  return o.mappings.every((m) => {
    if (typeof m !== 'object' || m === null) return false;
    const e = m as Record<string, unknown>;
    return (
      typeof e.testCaseId === 'string' &&
      Array.isArray(e.acIds) &&
      e.acIds.every((id) => typeof id === 'string') &&
      typeof e.reviewed === 'boolean'
    );
  });
}

/**
 * 用例计划完整度（AC 映射率）计算：纯函数，确定性。
 *
 * - 分母 covTotal = 冻结 AC 中 testable=true 的条目数（testable=false 不计分母）
 * - 分子 covFront = 被 ≥1 条「已 review 且未超限（≤MAX_ACS_PER_TEST_CASE）」用例映射的 AC 数；
 *   超限用例映射整体不计入分子（防"万能用例"），映射指向基线外 AC 忽略
 * - byRequirement：按 requirementId 分组（只含 den>0 的需求）
 * - uncovered：未覆盖 AC 清单（按需求分组，确定性排序）
 */
export function computeCoverage(acBaseline: AcBaseline, mapping: AcMapping): CoverageResult {
  const testable = acBaseline.acs.filter((ac) => ac.testable);
  const covTotal = testable.length;

  // 分子：被 ≥1 条已 review 且未超限的用例映射的 AC id 集合
  const covered = new Set<string>();
  for (const entry of mapping.mappings) {
    if (!entry.reviewed) continue;
    if (entry.acIds.length > MAX_ACS_PER_TEST_CASE) continue; // 超限整体不计分子（防万能用例）
    for (const acId of entry.acIds) covered.add(acId);
  }

  const byRequirement: Record<string, { num: number; den: number }> = {};
  const uncoveredByReq = new Map<string, string[]>();
  let covFront = 0;

  for (const ac of testable) {
    const g = byRequirement[ac.requirementId] ?? { num: 0, den: 0 };
    g.den += 1;
    if (covered.has(ac.id)) {
      g.num += 1;
      covFront += 1;
    } else {
      const lines = uncoveredByReq.get(ac.requirementId) ?? [];
      lines.push(`${ac.id}: ${ac.text}`);
      uncoveredByReq.set(ac.requirementId, lines);
    }
    byRequirement[ac.requirementId] = g;
  }

  // 未覆盖清单：按需求分组（需求 id 排序，组内保持基线顺序，确定性输出）
  const uncovered: string[] = [];
  for (const reqId of [...uncoveredByReq.keys()].sort()) {
    for (const line of uncoveredByReq.get(reqId) ?? []) {
      uncovered.push(`[${reqId}] ${line}`);
    }
  }

  return { covFront, covTotal, byRequirement, uncovered };
}
