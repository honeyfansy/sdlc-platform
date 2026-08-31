/**
 * @dlc/orc-gate — 缺口⑪/⑫：测试结果全通过校验 + 阶段级放行开关 + TestResultReport 结构化校验。
 *
 * 背景（测试阶段产出「测试结果报告」= TestResultReport，契约已冻结在 contracts：
 * total/passed/failed/coverage/passRate/cases，本模块只消费不引契约类型）：
 * - validateTestResultReport（缺口⑫，L2 规则 test-result-report）：
 *   TestResultReport 结构化字段校验——total>=0、passed+failed<=total、coverage 0-100、
 *   passRate 0-100、cases 数组 status 合法（passed/failed/skipped），返回 violations
 * - checkTestPassGate（缺口⑪ + E3 放行阈值，同规则）：
 *   测试结果全通过 pass gate + 覆盖率门槛——
 *   failed>0 且未开阶段级放行 → 违规「测试未全通过（failed=N），需全通过或开阶段级放行」（block）；
 *   failed>0 但 allowNonFullPass=true（产品在页面开「允许不 100% 通过也放行」）→ 放行附带
 *   最低通过率阈值 minPassRate（默认 100）：通过率低于阈值 → block「测试通过率 X% 低于放行阈值 Y%」，
 *   达到阈值 → 仅 flag（放行，标红）；
 *   coverage 低于门槛（可配，默认 80）→ 违规（默认 block；可配 flag-coverage 仅标红）
 *
 * 纯函数、确定性：同一输入 → 同一判定。规则接入见 l2.ts（runL2 switch）。
 * 本模块不 import @dlc/contracts（只消费 TestResultReport 的结构化字段，不引契约类型，
 * 避免把契约类型带进门禁判定逻辑；report 以 unknown 接收，形状自行守卫）。
 */

/** 覆盖率门槛（默认值，百分比 0-100）：测试报告覆盖率低于此线未达标 */
export const DEFAULT_COVERAGE_GATE_LINE = 80;

/**
 * 最低通过率阈值（默认值，百分比 0-100，E3）：阶段级放行（allowNonFullPass=true）时，
 * failed>0 且通过率低于此线不放行（block）。缺省 100 = 必须全通过（向后兼容）；
 * 设 80 = 通过率 ≥80% 才放行。
 */
export const DEFAULT_MIN_PASS_RATE = 100;

/** TestResultReport 结构化校验违规（字段路径 + 人类可读 message） */
export interface TestReportViolation {
  /** 字段路径：'/total'、'/passed'、'/failed'、'/coverage'、'/passRate'、'/cases'、'/cases[i].status'、'/'（整体非对象） */
  path: string;
  message: string;
}

/** 测试全通过 pass gate 违规（code + 严重级 + 人类可读 message） */
export interface TestPassGateViolation {
  /** 'not-full-pass'：failed>0（未 100% 通过，或通过率低于放行阈值）；'coverage-below-line'：覆盖率低于门槛 */
  code: 'not-full-pass' | 'coverage-below-line';
  /** 'block' = 阻断（打回补测）；'flag' = 标红不阻断（放行，阶段级放行开关/flag-coverage） */
  severity: 'block' | 'flag';
  message: string;
}

/** checkTestPassGate 参数（阈值全部可配，不硬编码） */
export interface TestPassGateOptions {
  /**
   * 阶段级放行开关：true = 允许测试非 100% 通过也放行（failed>0 仅 flag 标红不阻断）。
   * 默认 false = 必须全通过（failed=0）才放行
   */
  allowNonFullPass?: boolean;
  /**
   * 阶段级放行的最低通过率阈值（百分比 0-100，E3）：allowNonFullPass=true 时，
   * failed>0 且通过率低于此线 → block「测试通过率 X% 低于放行阈值 Y%」（不放行）；
   * 通过率达到阈值 → 仅 flag（放行，标红）。默认 100 = 必须全通过（向后兼容）
   */
  minPassRate?: number;
  /** 覆盖率门槛（百分比 0-100），默认 80 */
  coverageGateLine?: number;
  /** 覆盖率不足是否阻断：默认 true = 违规 block；false = 仅 flag（标红放行） */
  coverageBlock?: boolean;
}

/** 测试全通过 pass gate 判定结果 */
export interface TestPassGateResult {
  /** 是否放行（无 block 级违规；flag 级违规不阻断，放行） */
  passed: boolean;
  violations: TestPassGateViolation[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** 百分比格式化：保留 1 位小数（比较判定用未舍入原值，展示才舍入，避免"舍入通过"） */
function pct(n: number): string {
  return `${Math.round(n * 10) / 10}%`;
}

/** cases 里允许的 status（契约冻结） */
const CASE_STATUSES = new Set(['passed', 'failed', 'skipped']);

/**
 * 缺口⑫：TestResultReport 结构化校验（纯函数，确定性）。
 *
 * 对照 contracts 冻结的 TestResultReport（total/passed/failed/coverage/passRate/cases）：
 * - 整体必须是对象
 * - total/passed/failed 非负有限数值，且 passed+failed <= total
 * - coverage/passRate 0-100（百分比）
 * - cases 必须是数组，每项为对象：name 非空字符串 + status ∈ {passed, failed, skipped}
 * 返回 violations（空数组 = 合法）。只做结构化字段校验（pass gate / 覆盖率门槛判定归
 * checkTestPassGate）；数值本身只要求形状合法，业务语义（如 failed>0）不在此处判定。
 */
export function validateTestResultReport(report: unknown): TestReportViolation[] {
  const violations: TestReportViolation[] = [];
  if (!isRecord(report)) {
    return [{ path: '/', message: '必须是对象（TestResultReport）' }];
  }

  // 数值字段：非负有限数值（total/passed/failed 为用例计数，负值/非数值即非法）
  if (!isFiniteNumber(report.total) || report.total < 0) {
    violations.push({ path: '/total', message: 'total 必填（非负数值）' });
  }
  if (!isFiniteNumber(report.passed) || report.passed < 0) {
    violations.push({ path: '/passed', message: 'passed 必填（非负数值）' });
  }
  if (!isFiniteNumber(report.failed) || report.failed < 0) {
    violations.push({ path: '/failed', message: 'failed 必填（非负数值）' });
  }

  // 交叉约束：passed+failed <= total（三者都合法才判定，避免叠加噪音）
  if (
    isFiniteNumber(report.total) && report.total >= 0 &&
    isFiniteNumber(report.passed) && report.passed >= 0 &&
    isFiniteNumber(report.failed) && report.failed >= 0 &&
    report.passed + report.failed > report.total
  ) {
    violations.push({
      path: '/',
      message: `passed+failed（${report.passed}+${report.failed}）超过 total（${report.total}）`,
    });
  }

  // 百分比字段：0-100
  if (!isFiniteNumber(report.coverage) || report.coverage < 0 || report.coverage > 100) {
    violations.push({ path: '/coverage', message: 'coverage 必填（0-100 百分比）' });
  }
  if (!isFiniteNumber(report.passRate) || report.passRate < 0 || report.passRate > 100) {
    violations.push({ path: '/passRate', message: 'passRate 必填（0-100 百分比）' });
  }

  // cases：数组 + 每项 name/status
  if (!Array.isArray(report.cases)) {
    violations.push({ path: '/cases', message: 'cases 必填（数组）' });
  } else {
    report.cases.forEach((c, i) => {
      if (!isRecord(c)) {
        violations.push({ path: `/cases[${i}]`, message: '用例必须是对象（name/status）' });
        return;
      }
      if (typeof c.name !== 'string' || c.name.length === 0) {
        violations.push({ path: `/cases[${i}].name`, message: 'name 必填（非空字符串）' });
      }
      if (typeof c.status !== 'string' || !CASE_STATUSES.has(c.status)) {
        violations.push({
          path: `/cases[${i}].status`,
          message: `status '${String(c.status)}' 非法（须为 passed/failed/skipped）`,
        });
      }
    });
  }

  return violations;
}

/**
 * 缺口⑪ + E3：测试结果全通过 pass gate（纯函数，确定性）。
 *
 * 判定（测试结果 100% 通过才流转，除非阶段级放行开关——放行附带最低通过率阈值）：
 * - failed>0 且未开阶段级放行（allowNonFullPass=false）→ 违规「测试未全通过（failed=N），
 *   需全通过或开阶段级放行」（severity=block，打回）
 * - failed>0 但开了阶段级放行（allowNonFullPass=true）→ 放行附带最低通过率阈值
 *   minPassRate（默认 100）：
 *   - 通过率低于阈值 → 违规「测试通过率 X% 低于放行阈值 Y%」（severity=block，打回，E3）
 *   - 通过率达到阈值 → 仅 flag（severity=flag，放行，看板标红）：产品在页面开
 *     「允许不 100% 通过也放行」且通过率达标
 * - coverage 低于门槛（默认 80，可配）→ 违规「测试覆盖率 X% 低于门槛 Y%」：
 *   默认 severity=block；coverageBlock=false（规则参数 flag-coverage）→ 仅 flag
 * - failed=0 且 coverage 达标 → 放行（无违规）
 *
 * 本函数只做 pass gate 判定，不做结构校验（结构非法由 validateTestResultReport 负责，
 * 本函数对非数值字段防御性跳过——结构违规会由 L2 规则层另行阻断，只严不松）。
 */
export function checkTestPassGate(
  report: unknown,
  allowNonFullPass?: boolean | TestPassGateOptions,
): TestPassGateResult {
  const options: TestPassGateOptions =
    typeof allowNonFullPass === 'boolean' || allowNonFullPass === undefined
      ? { allowNonFullPass }
      : allowNonFullPass;
  const allowFullPass = options.allowNonFullPass ?? false;
  const minPassRate = options.minPassRate ?? DEFAULT_MIN_PASS_RATE;
  const coverageGateLine = options.coverageGateLine ?? DEFAULT_COVERAGE_GATE_LINE;
  const coverageBlock = options.coverageBlock ?? true;

  const violations: TestPassGateViolation[] = [];
  const r = isRecord(report) ? report : {};

  // 全通过校验（缺口⑪ + E3 放行阈值）：failed>0 未开放行 → block；
  // 开放行 → 放行附带最低通过率阈值：通过率低于阈值 → block「低于放行阈值」，达到阈值 → 仅 flag（放行）
  if (isFiniteNumber(r.failed) && r.failed > 0) {
    if (allowFullPass) {
      if (isFiniteNumber(r.passRate) && r.passRate < minPassRate) {
        violations.push({
          code: 'not-full-pass',
          severity: 'block',
          message: `测试通过率 ${pct(r.passRate)} 低于放行阈值 ${minPassRate}%`,
        });
      } else {
        violations.push({
          code: 'not-full-pass',
          severity: 'flag',
          message: `测试未全通过（failed=${r.failed}）—— 阶段级放行开关已开启，放行（仅标红）`,
        });
      }
    } else {
      violations.push({
        code: 'not-full-pass',
        severity: 'block',
        message: `测试未全通过（failed=${r.failed}），需全通过或开阶段级放行`,
      });
    }
  }

  // 覆盖率门槛：低于门槛 → 违规（默认 block）或仅 flag（可配）
  if (isFiniteNumber(r.coverage) && r.coverage < coverageGateLine) {
    violations.push({
      code: 'coverage-below-line',
      severity: coverageBlock ? 'block' : 'flag',
      message: coverageBlock
        ? `测试覆盖率 ${pct(r.coverage)} 低于门槛 ${coverageGateLine}%`
        : `测试覆盖率 ${pct(r.coverage)} 低于门槛 ${coverageGateLine}%（仅标红，放行）`,
    });
  }

  return {
    passed: violations.every((v) => v.severity !== 'block'),
    violations,
  };
}
