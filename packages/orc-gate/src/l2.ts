/**
 * @dlc/orc-gate — M-ORC-02 门禁编排：L2 规则检查（确定性，挂载点 A）+ based_on 漂移检测。
 *
 * 语义（v0.3 §契约#2/#3）：
 * - driftCheck：based_on（产物头部登记的输入版本快照）落后于上游最新版本 → stale，
 *   发现 stale 不允许进入下游（L2 规则 / 编排层流转检查直接阻断，不是 L3 软标记）
 * - L2 确定性规则（规则字符串 → 违规列表，纯函数）：
 *     required-artifact-types:<t1>,<t2>   必需产物类型齐备
 *     based-on-key:<key>                  每个产物的 based_on 必须含该键
 *     checksum-present                    每个产物 checksum 非空
 *     drift-check                         产物 based_on 与上游 stageInputs 版本对齐（stale 即违规）
 *     ac-mapping-coverage[:<gateLine>,<floor>[,block]]
 *                                         B1 用例计划完整度（AC 映射率）门禁（report-only）：
 *                                         covFront/covTotal + 单需求下限双条件，默认门禁线 80/下限 60，
 *                                         'block' 尾参 = V2 阻断模式；需 L2RuleInput.coverage 提供
 *                                         AC 基线 + 用例映射（缺输入即违规，只严不松）
 *     git-engineering-completeness[:report-only]
 *                                         缺口⑨：完整的「修改工程 + 工程 git + 分支」校验——
 *                                         repo/branch 缺失 → 违规「工程 git/分支不完整」；
 *                                         产物里没有架构 schema 声明 → 违规「缺架构 schema 声明」，
 *                                         ':report-only' 参数 = 缺声明最多 flag（标红不阻断），
 *                                         其余违规一律 block；需 L2RuleInput.gitEngineering
 *     architecture-schema-valid          缺口⑩：ArchitectureSchema 结构化字段校验（projectId/repo/
 *                                         branch 必填、repo 形如 git URL）；需 L2RuleInput.architectureSchema
 *     test-result-report[:<coverageGateLine>[,flag-coverage][,minPassRate=<N>]]
 *                                         缺口⑪/⑫ + E3 放行阈值：测试结果报告校验 + 全通过 pass gate——
 *                                         validateTestResultReport 结构化校验（total>=0、passed+failed<=total、
 *                                         coverage/passRate 0-100、cases status 合法）；
 *                                         failed>0 且未开阶段级放行 → 违规「测试未全通过，需全通过或开阶段级放行」；
 *                                         allowNonFullPass=true 时放行附带最低通过率阈值 minPassRate（默认 100）：
 *                                         通过率低于阈值 → block「测试通过率 X% 低于放行阈值 Y%」，达到阈值 → 仅 flag（放行）；
 *                                         coverage 低于门槛（默认 80，首个数值参数可覆盖）→ 违规（默认 block，
 *                                         'flag-coverage' 尾参 = 仅 flag）；需 L2RuleInput.testReport +
 *                                         L2RuleInput.allowNonFullPass
 *   未知规则 = 违规（门禁只严不松 F-1002，避免静默降严）
 *
 * 注意：L2 只出判定（passed/violations），不写 StageState、不做状态转移（AT-3）。
 */

import type { ArtifactRef } from '@dlc/contracts';
import type { DriftCheckInput, DriftCheckResult } from '@dlc/contracts-internal';
import { computeCoverage, MAX_ACS_PER_TEST_CASE } from './coverage.js';
import { evaluateCoverageGate } from './coverage-gate.js';
import type { CoverageGateResult } from './coverage-gate.js';
import { checkGitEngineeringCompleteness, validateArchitectureSchema } from './git-schema.js';
import { checkTestPassGate, validateTestResultReport } from './test-report.js';
import type { L2Result, L2RuleInput } from './types.js';

/** L2 已实现规则基名（无参数；供 gate-meta / UI 下拉与发布校验引用） */
export const L2_RULE_IDS = [
  'required-artifact-types',
  'based-on-key',
  'checksum-present',
  'drift-check',
  'ac-mapping-coverage',
  'git-engineering-completeness',
  'architecture-schema-valid',
  'test-result-report',
] as const;

/** driftCheck 纯函数实际所需的最小输入（接缝 DriftCheckInput 的超集） */
export type DriftCheckCore = Pick<DriftCheckInput, 'basedOn' | 'upstreamLatest'>;

/**
 * based_on 漂移检测：basedOn[key] 与 upstreamLatest[key] 同时存在且不等 → 该键 stale。
 * 语义（最小、确定）：任何与上游最新版本不一致的登记值都视为落后；
 * “based_on 漏登记上游键”不属于漂移（属登记缺失，由 L2 规则 based-on-key 覆盖）。
 */
export function driftCheck(input: DriftCheckCore): DriftCheckResult {
  const staleKeys: string[] = [];
  for (const [key, value] of Object.entries(input.basedOn)) {
    const latest = input.upstreamLatest[key];
    if (latest !== undefined && latest !== value) {
      staleKeys.push(key);
    }
  }
  return { stale: staleKeys.length > 0, staleKeys };
}

/** 从上游产物引用推导 upstreamLatest（key = artifactId，value = version） */
function deriveUpstreamLatest(stageInputs: ArtifactRef[]): Record<string, string> {
  const latest: Record<string, string> = {};
  for (const a of stageInputs) {
    latest[a.artifactId] = a.version;
  }
  return latest;
}

/** 拆规则字符串：'required-artifact-types:req-doc,arch-doc' → ['required-artifact-types', 'req-doc,arch-doc'] */
function splitRule(rule: string): [string, string | undefined] {
  const idx = rule.indexOf(':');
  if (idx === -1) return [rule, undefined];
  return [rule.slice(0, idx), rule.slice(idx + 1)];
}

/**
 * 解析 ac-mapping-coverage 规则参数：'80,60,block' → { gateLine: 80, perReqFloor: 60, blockMode: true }。
 * 语法：逗号分隔，前两个数值 = 门禁线 / 单需求下限，'block' 标记 = V2 阻断模式；
 * 未知 token 忽略（参数合法性与取值范围归配置层，此处不静默改判）。
 */
function parseCoverageParams(param: string | undefined): {
  gateLine?: number;
  perReqFloor?: number;
  blockMode?: boolean;
} {
  const out: { gateLine?: number; perReqFloor?: number; blockMode?: boolean } = {};
  if (!param) return out;
  for (const token of param.split(',')) {
    const t = token.trim();
    if (t === 'block') {
      out.blockMode = true;
    } else if (/^\d+(\.\d+)?$/.test(t)) {
      const n = Number(t);
      if (out.gateLine === undefined) out.gateLine = n;
      else if (out.perReqFloor === undefined) out.perReqFloor = n;
    }
  }
  return out;
}

/**
 * 解析 git-engineering-completeness 规则参数：'report-only' → { reportOnly: true }。
 * 语义：缺架构 schema 声明 → 标红不阻断（decision=flag）；不传该参数时缺声明与
 * repo/branch 缺失一样按普通违规 block（只严不松）。未知 token 忽略（与覆盖率参数一致）。
 */
function parseGitParams(param: string | undefined): { reportOnly: boolean } {
  if (!param) return { reportOnly: false };
  return { reportOnly: param.split(',').some((t) => t.trim() === 'report-only') };
}

/**
 * 解析 test-result-report 规则参数：'80,flag-coverage,minPassRate=80' →
 * { coverageGateLine: 80, coverageFlag: true, minPassRate: 80 }。
 * 语法：逗号分隔，首个数值 = 覆盖率门槛（默认 80，由 checkTestPassGate 兜底），
 * 'flag-coverage' 标记 = 覆盖率不足仅 flag（标红放行，不阻断），
 * 'minPassRate=<N>' = 阶段级放行的最低通过率阈值（默认 100，缺省 = 必须全通过，向后兼容）；
 * 未知 token 忽略（参数合法性与取值范围归配置层，此处不静默改判）。
 */
function parseTestReportParams(param: string | undefined): {
  coverageGateLine?: number;
  coverageFlag?: boolean;
  minPassRate?: number;
} {
  const out: { coverageGateLine?: number; coverageFlag?: boolean; minPassRate?: number } = {};
  if (!param) return out;
  for (const token of param.split(',')) {
    const t = token.trim();
    if (t === 'flag-coverage') {
      out.coverageFlag = true;
    } else {
      const m = /^minPassRate=(\d+(?:\.\d+)?)$/.exec(t);
      if (m) {
        out.minPassRate = Number(m[1]);
      } else if (/^\d+(\.\d+)?$/.test(t)) {
        out.coverageGateLine = Number(t);
      }
    }
  }
  return out;
}

/**
 * L2 确定性规则求值：纯函数，同一输入 → 同一 violations。
 * 无规则 → 通过（空违规）；规则为空字符串被 mergeGateConfigs 过滤，此处防御性跳过。
 */
export function runL2(input: L2RuleInput): L2Result {
  const violations: string[] = [];
  const { artifacts, stageInputs, rules } = input;
  /** ac-mapping-coverage 规则判定结果（用于聚合 decision + coverage 到 L2Result） */
  let coverageGate: CoverageGateResult | undefined;
  /** 声明了覆盖率规则但输入缺失（report-only flag，不阻断——V1 语义） */
  let coverageMissing = false;
  /** git-engineering-completeness：缺架构 schema 声明且 ':report-only' → 标红不阻断（最多 flag） */
  let gitReportOnly = false;
  /** git-engineering-completeness：repo/branch 缺失或缺输入等阻断违规 → 整体 block（优先于 report-only 语义） */
  let gitBlocking = false;
  /** test-result-report：结构非法 / failed>0 未开放行 / 通过率低于放行阈值 / 覆盖率不足（默认）等阻断违规 → 整体 block */
  let testBlocking = false;
  /** test-result-report：failed>0 但开阶段级放行且通过率达到阈值 / 覆盖率不足但 'flag-coverage' → 标红不阻断（最多 flag） */
  let testFlag = false;

  for (const rule of rules) {
    const [id, param] = splitRule(rule);
    switch (id) {
      case 'required-artifact-types': {
        const types = (param ?? '')
          .split(',')
          .map((t) => t.trim())
          .filter((t) => t.length > 0);
        if (types.length === 0) {
          violations.push(`规则 '${rule}': 缺少参数（必需产物类型列表）`);
          break;
        }
        const present = new Set<string>(artifacts.map((a) => a.type));
        for (const t of types) {
          if (!present.has(t)) violations.push(`缺少必需产物类型 '${t}'`);
        }
        break;
      }
      case 'based-on-key': {
        const key = (param ?? '').trim();
        if (key.length === 0) {
          violations.push(`规则 '${rule}': 缺少参数（based_on 键名）`);
          break;
        }
        for (const a of artifacts) {
          if (!(key in (a.metaHeader.based_on ?? {}))) {
            violations.push(`产物 '${a.artifactId}' based_on 缺少键 '${key}'`);
          }
        }
        break;
      }
      case 'checksum-present': {
        for (const a of artifacts) {
          if (typeof a.checksum !== 'string' || a.checksum.length === 0) {
            violations.push(`产物 '${a.artifactId}' checksum 为空`);
          }
        }
        break;
      }
      case 'drift-check': {
        const upstreamLatest = deriveUpstreamLatest(stageInputs);
        for (const a of artifacts) {
          const res = driftCheck({ basedOn: a.metaHeader.based_on ?? {}, upstreamLatest });
          if (res.stale) {
            violations.push(`产物 '${a.artifactId}' based_on 落后于上游最新版本: ${res.staleKeys.join(', ')}`);
          }
        }
        break;
      }
      case 'ac-mapping-coverage': {
        // B1 用例计划完整度（AC 映射率）门禁：确定性 L2 检查，report-only（V1）不阻断。
        // 需要 L2RuleInput.coverage（AC 基线 + 用例映射）；声明了规则但输入缺失 → 违规（只严不松）。
        if (!input.coverage) {
          violations.push(`规则 '${rule}': 缺少覆盖率输入（AC 基线 + 用例映射）—— 无法验证，report-only 标红不阻断`);
          coverageMissing = true;
          break;
        }
        const p = parseCoverageParams(param);
        const { baseline, mapping } = input.coverage;

        // 单用例映射 AC 上限 ≤3（防"万能用例"，方案 §三.4）：超限映射整体不计分子
        // （computeCoverage 已排除），此处显式报违规，防止静默丢弃
        for (const m of mapping.mappings) {
          if (m.acIds.length > MAX_ACS_PER_TEST_CASE) {
            violations.push(
              `用例 '${m.testCaseId}' 映射 ${m.acIds.length} 个 AC，超过单用例上限 ${MAX_ACS_PER_TEST_CASE}（该用例映射不计入分子）`,
            );
          }
        }

        const result = computeCoverage(baseline, mapping);
        const gate = evaluateCoverageGate(
          { acVersion: baseline.version, ...result },
          {
            gateLine: p.gateLine ?? input.coverage.gateLine,
            perRequirementFloor: p.perReqFloor ?? input.coverage.perRequirementFloor,
            blockMode: p.blockMode ?? input.coverage.blockMode,
          },
        );
        coverageGate = gate;

        // 未达标项（低于门禁线 + 低于单需求下限）写入 violations；
        // 门禁未通过时，未覆盖 AC 清单一并写入（任务口径：violations 含未覆盖 AC 清单）
        violations.push(...gate.gateViolations);
        if (gate.decision !== 'pass') {
          violations.push(...gate.uncovered);
        }
        break;
      }
      case 'git-engineering-completeness': {
        // 缺口⑨：完整的「修改工程 + 工程 git + 分支」校验（对照架构 schema 声明）。
        // ':report-only' 参数 = 缺架构 schema 声明最多 flag（标红不阻断）；repo/branch 缺失、
        // 缺 git 工程信息输入等其余违规一律 block（只严不松，无法验证即不通过）。
        const p = parseGitParams(param);
        if (!input.gitEngineering) {
          violations.push(
            `规则 '${rule}': 缺少 git 工程信息输入（repo/branch/架构 schema 声明）—— 无法验证，只严不松`,
          );
          gitBlocking = true;
          break;
        }
        const gitResult = checkGitEngineeringCompleteness(input.gitEngineering);
        for (const v of gitResult.violations) {
          violations.push(v.message);
        }
        if (gitResult.missingSchemaDeclaration && p.reportOnly) {
          gitReportOnly = true; // 缺架构 schema 声明 + report-only → 标红不阻断（最多 flag）
        } else if (!gitResult.complete) {
          gitBlocking = true; // repo/branch 缺失或默认（非 report-only）缺声明 → block
        }
        break;
      }
      case 'architecture-schema-valid': {
        // 缺口⑩：对着 ArchitectureSchema 结构化字段校验（projectId/repo/branch 必填、
        // repo 形如 git URL）。声明了规则但缺 schema 输入 → 违规（只严不松，无法验证即不通过）。
        if (input.architectureSchema === undefined) {
          violations.push(`规则 '${rule}': 缺少架构 schema 输入（ArchitectureSchema 文档）—— 无法验证，只严不松`);
          break;
        }
        for (const v of validateArchitectureSchema(input.architectureSchema)) {
          violations.push(`架构 schema${v.path}: ${v.message}`);
        }
        break;
      }
      case 'test-result-report': {
        // 缺口⑪/⑫ + E3：测试结果报告结构化校验 + 全通过 pass gate（阶段级放行开关 + 最低通过率阈值）。
        // 需要 L2RuleInput.testReport（TestResultReport）+ allowNonFullPass（产品在页面开的
        // 「允许不 100% 通过也放行」）；声明了规则但缺报告输入 → 违规（只严不松，无法验证即不通过）。
        if (input.testReport === undefined) {
          violations.push(
            `规则 '${rule}': 缺少测试结果报告输入（TestResultReport）—— 无法验证，只严不松`,
          );
          testBlocking = true;
          break;
        }
        // 缺口⑫：结构化校验（total/passed/failed/coverage/passRate/cases status），
        // 结构非法 → 阻断（只严不松，报告内容不可信即不通过）
        for (const v of validateTestResultReport(input.testReport)) {
          violations.push(`测试结果报告${v.path}: ${v.message}`);
          testBlocking = true;
        }
        // 缺口⑪ + E3：全通过 pass gate + 覆盖率门槛（允许非全通过 → 放行附带最低通过率阈值，
        // 通过率低于阈值 → block「低于放行阈值」，达到阈值 → 仅 flag 放行）
        const p = parseTestReportParams(param);
        const gate = checkTestPassGate(input.testReport, {
          allowNonFullPass: input.allowNonFullPass,
          minPassRate: p.minPassRate,
          coverageGateLine: p.coverageGateLine,
          coverageBlock: !p.coverageFlag,
        });
        for (const v of gate.violations) {
          violations.push(v.message);
          if (v.severity === 'block') testBlocking = true;
          else testFlag = true;
        }
        break;
      }
      default:
        violations.push(`未知 L2 规则 '${rule}'（门禁只严不松，拒绝静默降严）`);
    }
  }

  // decision 仅当存在非阻断语义时输出（覆盖率未达标 / 缺覆盖率输入 / git 缺 schema 声明
  // report-only / 测试报告 flag 级放行），由 GateChainImpl 用于 L2 非通过时的决策；普通规则违规 +
  // git repo/branch 缺失 + 测试报告结构非法/未全通过一律 block（只严不松）。阻断违规优先级最高：
  // 一旦存在整体 block（git 或 test），不允许被任何 report-only / 放行语义降级为 flag。
  const coverageDecision =
    gitBlocking || testBlocking
      ? undefined
      : coverageGate && coverageGate.decision !== 'pass'
        ? coverageGate.decision
        : coverageMissing || gitReportOnly || testFlag
          ? 'flag' // 缺覆盖率输入 / git 缺 schema 声明（report-only）/ 测试放行 flag = 标红不阻断
          : undefined;

  return {
    passed: violations.length === 0,
    violations,
    decision: coverageDecision,
    coverage: coverageGate?.coverage,
  };
}
