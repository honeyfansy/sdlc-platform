/**
 * SK-04 L1 检查规则（纯函数）—— 实现《SK04-用例粒度档位设计-v1.md》§7.3 引擎内部职责清单 4。
 *
 *  - R1 承诺登记表 schema 校验（对照表字段齐全，§2.2）；
 *  - R2 前置档用例在 dev 完成前已登记（dev status/时间戳对比，§3.1）；
 *  - R3 前置档覆盖率 `cov_front ≥ 门禁线`（阻断，§5.3 T1 判定；门禁线默认 0.8，§5.4）；
 *  - R4 T1 阶段禁止产出单元档用例（防幻觉伪覆盖，§4.4 规则 2）；
 *  - R5 T2 后单元用例断言引用的符号存在于 dev 产物（防伪覆盖，§4.4 规则 1）。
 *
 * 每项返回 `{ rule, pass, violations[] }`；violations 为空即 pass。
 */
import {
  computeCoverage,
  isPrePromise,
  validateCommitment,
} from './commitment-registry.js';
import type { CommitmentEntry, Tier } from './types.js';

/** 单条 L1 检查结果。 */
export interface L1RuleResult {
  rule: string;
  pass: boolean;
  /** 违规说明清单（pass=true 时为空数组）。 */
  violations: string[];
}

/** R5 检查对象的最小结构（用例 + 断言引用的符号）。 */
export interface SymbolReferencingCase {
  caseId: string;
  tier: Tier;
  symbolRefs: string[];
}

/** R4 检查对象的最小结构（用例 + 档位）。 */
export interface TieredCase {
  caseId: string;
  tier: Tier;
}

/** 默认门禁线（§5.4 定案：目标 100%、门禁 80%）。 */
export const DEFAULT_COVERAGE_GATE = 0.8;

/**
 * R1：承诺登记表 schema 校验 —— 每条目经 `validateCommitment`（字段齐全 + 枚举/类型 + reviewed 状态关联）。
 * 违规：任一登记条目字段不合法。
 */
export function checkR1(entries: CommitmentEntry[]): L1RuleResult {
  const violations: string[] = [];
  for (const entry of entries) {
    const result = validateCommitment(entry);
    if (!result.valid) {
      violations.push(`承诺登记表 schema 违规（contract_ref=${entry.contract_ref}）: ${result.errors.join('; ')}`);
    }
  }
  return { rule: 'R1', pass: violations.length === 0, violations };
}

/** R2 检查选项。 */
export interface R2Options {
  /** 期望已登记的前置档场景标识（contract_ref 或需求 ID 命中任一即算已登记）。 */
  expectedPreScenarioIds?: string[];
}

/**
 * R2：前置档用例在 dev 完成前已登记（§2.2 promise=pre 语义 + §3.1 L1 检查）。
 * 对每条 `promise=pre` 登记：
 *  - 必须已在 dev 完成前生成（generated_at ≤ devCompletedAt）；
 *  - 必须已登记为 ready 语义（status ∈ reviewed | ready；draft/pending-post 视为未兑现）。
 * 可选 `expectedPreScenarioIds`：期望的前置档场景必须已出现在登记表中（登记完整性）。
 */
export function checkR2(
  entries: CommitmentEntry[],
  devCompletedAt: string,
  opts: R2Options = {},
): L1RuleResult {
  const violations: string[] = [];
  for (const entry of entries) {
    if (!isPrePromise(entry.promise)) continue;
    if (entry.status !== 'reviewed' && entry.status !== 'ready') {
      violations.push(
        `前置档承诺未在 dev 完成前登记为 ready: ${entry.contract_ref}（status=${entry.status}）`,
      );
    }
    if (entry.generated_at > devCompletedAt) {
      violations.push(
        `前置档登记晚于 dev 完成: ${entry.contract_ref}（generated_at=${entry.generated_at} > dev 完成 ${devCompletedAt}）`,
      );
    }
  }
  for (const id of opts.expectedPreScenarioIds ?? []) {
    const registered = entries.some(
      (e) => e.contract_ref === id || e.mapped_req_ids.includes(id),
    );
    if (!registered) violations.push(`前置档场景未登记: ${id}`);
  }
  return { rule: 'R2', pass: violations.length === 0, violations };
}

/**
 * R3：前置档覆盖率门禁（§5.3 T1 判定：cov_front ≥ 前置档门禁线，阻断）。
 * 口径 = computeCoverage(scope='front')；门禁线可覆写（默认 0.8）。
 */
export function checkR3(
  entries: CommitmentEntry[],
  frozenACs: string[],
  opts: { gate?: number } = {},
): L1RuleResult {
  const gate = opts.gate ?? DEFAULT_COVERAGE_GATE;
  const report = computeCoverage(entries, frozenACs, { scope: 'front', gate });
  if (report.meetsGate) return { rule: 'R3', pass: true, violations: [] };
  return {
    rule: 'R3',
    pass: false,
    violations: [
      `前置档覆盖率 ${formatRate(report.rate)} < 门禁线 ${gate}（冻结 AC ${report.frozenACs.length} 个，覆盖 ${report.coveredACs.length} 个）`,
    ],
  };
}

/**
 * R4：T1 阶段禁止产出单元档用例（§4.4 规则 2：产出即视为幻觉，L2 规则拦截）。
 * 违规：用例集中存在 tier=unit 的用例（列出 caseId）。
 */
export function checkR4(cases: TieredCase[]): L1RuleResult {
  const violations = cases
    .filter((c) => c.tier === 'unit')
    .map((c) => `T1 产出单元档用例（幻觉伪覆盖风险）: ${c.caseId}`);
  return { rule: 'R4', pass: violations.length === 0, violations };
}

/**
 * R5：T2 单元用例断言引用的符号存在于 dev 产物（§4.4 规则 1）。
 * 对每条 tier=unit 用例：symbolRefs 全部命中 devSymbols；缺失即违规（列出 caseId 与缺失符号）。
 */
export function checkR5(cases: SymbolReferencingCase[], devSymbols: string[]): L1RuleResult {
  const violations: string[] = [];
  for (const c of cases) {
    if (c.tier !== 'unit') continue;
    const missing = c.symbolRefs.filter((s) => !devSymbols.includes(s));
    if (missing.length > 0) {
      violations.push(`单元用例断言引用符号不存在于 dev 产物: ${c.caseId} → ${missing.join(', ')}`);
    }
  }
  return { rule: 'R5', pass: violations.length === 0, violations };
}

/** L1 汇总检查输入。 */
export interface L1CheckInput {
  commitments: CommitmentEntry[];
  /** 提供则执行 R2（dev 完成时点）。 */
  devCompletedAt?: string;
  /** 提供则执行 R4（T1 用例集）。 */
  t1Cases?: TieredCase[];
  /** 提供则执行 R5（T2 用例集 + dev 符号）。 */
  t2Cases?: SymbolReferencingCase[];
  devSymbols?: string[];
  /** 提供则执行 R3（前置档覆盖率，冻结 AC 分母）。 */
  frozenACs?: string[];
  expectedPreScenarioIds?: string[];
}

/** 按可用输入执行 R1~R5 子集，返回逐条结果（供编排层/引擎内联执行，§7.3 职责 4）。 */
export function runL1Checks(input: L1CheckInput): L1RuleResult[] {
  const results: L1RuleResult[] = [checkR1(input.commitments)];
  if (input.devCompletedAt !== undefined) {
    results.push(checkR2(input.commitments, input.devCompletedAt, {
      expectedPreScenarioIds: input.expectedPreScenarioIds,
    }));
  }
  if (input.frozenACs !== undefined) {
    results.push(checkR3(input.commitments, input.frozenACs));
  }
  if (input.t1Cases !== undefined) results.push(checkR4(input.t1Cases));
  if (input.t2Cases !== undefined && input.devSymbols !== undefined) {
    results.push(checkR5(input.t2Cases, input.devSymbols));
  }
  return results;
}

/** 覆盖率格式化（0.1234 → '12.3%'）。 */
function formatRate(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}
