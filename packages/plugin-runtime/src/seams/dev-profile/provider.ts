/**
 * DefaultDevProfileRegistry — 开发 profile seam 三件套之二：Provider（实现类）。
 *
 * 内存 Map 注册表：加载即注册 `ctx.devProfiles`，构造时预置 3 个语言 profile
 * （typescript / java / python），每个 profile 携带确定性 lint 规则 id 集合 +
 * 单测框架名 + 覆盖率下限。
 *
 * Provider name = 'default-profiles'（经 `providerName()` 自报，与
 * seams/{execution,ai-capability,gate-l3} 同约定）：作为 Service 子类插件加载
 * （patch 里 loader entry 的 name 指向本文件），fiber 卸载时自动撤销注册。
 *
 * `checkLint` 是「确定性规范门禁」的示范实现：按 profile.lintRules 逐条对源码做
 * 确定性检查（同一源码 → 同一违规列表），不依赖任何 LLM。
 *
 * ── 真实 lint 工具适配器（本文件 + eslint-adapter.ts）──────────────────────
 * typescript 走「真实 eslint 适配器」：spawn 项目根 `node_modules/.bin/eslint`
 * （`--format json`，源码写 os.tmpdir() 临时文件，见 eslint-adapter.ts），把 JSON
 * 输出解析成 violations；eslint 不存在 / 无 TS 插件 / 执行失败 / 超时 → **优雅回退**
 * 到本文件的正则启发式（保留确定性能力，不崩不 hang）。java / python 仍走正则
 * 启发式（同法接 golangci-lint / pylint，见文件末尾「真实落地路径」）。
 * 可选 env：DLC_ESLINT_BIN 覆盖 eslint 可执行文件路径（缺省自动向上查找仓库根）。
 */
import { Context } from '@deepseek-ai/cordis'
import { lintWithEslint, TS_ESLINT_RULE_MAP } from './eslint-adapter.js'
import {
  DevProfileRegistry,
  type DevProfile,
  type LintResult,
} from './definition.js'

/** 语言寻址键归一化：大小写不敏感（'TypeScript' → 'typescript'）。 */
function normalizeLanguage(language: string): string {
  return language.trim().toLowerCase()
}

/** 预置 3 个语言 profile：语言 + 确定性 lint 规则 + 单测框架 + 覆盖率下限。 */
const presetProfiles: DevProfile[] = [
  {
    id: 'ts-default',
    language: 'typescript',
    lintRules: ['no-console', 'no-todo', 'no-unused'],
    testFramework: 'vitest',
    coverageFloor: 80,
  },
  {
    id: 'java-default',
    language: 'java',
    lintRules: ['no-system-out', 'no-todo', 'naming-convention'],
    testFramework: 'junit5',
    coverageFloor: 70,
  },
  {
    id: 'python-default',
    language: 'python',
    lintRules: ['no-print', 'no-todo', 'naming-convention'],
    testFramework: 'pytest',
    coverageFloor: 75,
  },
]

export class DefaultDevProfileRegistry extends DevProfileRegistry {
  /** key = 归一化语言名；value = 注册时的完整 profile（含 id / lintRules / testFramework / coverageFloor）。 */
  private readonly profiles = new Map<string, DevProfile>()

  constructor(ctx: Context) {
    super(ctx)
    for (const profile of presetProfiles) {
      this.register(profile)
    }
  }

  /** Provider 自报标识：default-profiles（与 seams/{execution,ai-capability,gate-l3} 的 providerName 约定一致）。 */
  override providerName(): string {
    return 'default-profiles'
  }

  override register(profile: DevProfile): void {
    const key = normalizeLanguage(profile.language)
    if (this.profiles.has(key)) {
      throw new Error(`dev profile already registered for language '${profile.language}'`)
    }
    this.profiles.set(key, profile)
  }

  override resolve(language: string): DevProfile | undefined {
    return this.profiles.get(normalizeLanguage(language))
  }

  override list(): DevProfile[] {
    return [...this.profiles.values()]
  }

  override checkLint(language: string, source: string): LintResult {
    const profile = this.resolve(language)
    if (profile === undefined) {
      // 无法门禁就不能静默放行：未知语言抛错并列出已注册语言（与 aiCapabilities.run 的失败口径一致）。
      throw new Error(
        `dev profile not found for language '${language}' (registered: ${[...this.profiles.keys()].join(', ') || 'none'})`,
      )
    }
    const normLang = normalizeLanguage(profile.language)
    // 真实 lint 工具路径（typescript → eslint）：成功则以 eslint 结果为准（真实工具
    // 优先于启发式，包括 eslint 独有的发现如语法错误）；失败（eslint 不存在 / 无 TS
    // 插件 / 执行出错 / 超时）→ 返回 null，优雅回退到下方正则启发式，不崩不 hang。
    if (normLang === 'typescript') {
      const eslintViolations = lintWithEslint(source, profile.lintRules)
      if (eslintViolations !== null) {
        // L2「只严不松」：profile.lintRules 里无 eslint 映射的规则 id 记为违规，拒绝静默降严。
        const unmapped = profile.lintRules
          .filter((rule) => !(rule in TS_ESLINT_RULE_MAP))
          .map((rule) => `未知 lint 规则 '${rule}' 无 eslint 映射（门禁只严不松，拒绝静默降严）`)
        const violations = [...unmapped, ...eslintViolations]
        return { ok: violations.length === 0, violations }
      }
      // eslint 不可用/失败：fallthrough 到正则启发式。
    }
    // 正则启发式回退路径（java / python 常驻；typescript 在 eslint 不可用时兜底）：
    // 确定性、零外部依赖，保证 checkLint 永远有结果。
    const violations: string[] = []
    for (const rule of profile.lintRules) {
      violations.push(...evaluateRule(rule, normLang, source))
    }
    return { ok: violations.length === 0, violations }
  }
}

export default DefaultDevProfileRegistry

/* ─────────────────────────── 确定性 lint 规则求值 ─────────────────────────── */

/** 规则求值分派：规则 id → 违规列表。未知规则 = 违规（L2「只严不松」语义，拒绝静默降严）。 */
function evaluateRule(rule: string, language: string, source: string): string[] {
  switch (rule) {
    case 'no-console': {
      const re = /\bconsole\.(?:log|warn|error|info|debug)\b/g
      return collectMatches(source, re, (m) => `'${m[0]}' 出现在第 ${lineOf(source, m.index)} 行`)
    }
    case 'no-todo': {
      const re = /\bTODO\b/g
      return collectMatches(source, re, (m) => `'TODO' 标记出现在第 ${lineOf(source, m.index)} 行`)
    }
    case 'no-unused':
      return checkNoUnused(source)
    case 'no-system-out': {
      const re = /\bSystem\.out\.(?:print|println)\b/g
      return collectMatches(source, re, (m) => `'${m[0]}' 出现在第 ${lineOf(source, m.index)} 行`)
    }
    case 'no-print': {
      const re = /\bprint\s*\(/g
      return collectMatches(source, re, (m) => `'print(' 出现在第 ${lineOf(source, m.index)} 行`)
    }
    case 'naming-convention':
      return checkNamingConvention(language, source)
    default:
      return [`未知 lint 规则 '${rule}'（门禁只严不松，拒绝静默降严）`]
  }
}

/** 收集一个全局正则的全部命中并逐条格式化（violation 前缀统一为 `ruleId: ...`，便于机器解析）。 */
function collectMatches(
  source: string,
  re: RegExp,
  format: (m: RegExpExecArray) => string,
): string[] {
  const out: string[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(source)) !== null) out.push(format(m))
  return out
}

/** 命中位置 → 行号（1-based）。 */
function lineOf(source: string, index: number): number {
  return source.slice(0, index).split('\n').length
}

/**
 * no-unused（确定性启发式）：`const|let|var` 声明的标识符在源码中只出现一次
 * （即只有声明处）→ 判定未使用。字符串/注释里的同名子串会稀释计数，这是示范级
 * 启发式的已知局限；真实落地由 eslint no-unused-vars / tsc noUnusedLocals 兜底。
 */
function checkNoUnused(source: string): string[] {
  const violations: string[] = []
  const declRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g
  const seen = new Set<string>()
  let m: RegExpExecArray | null
  while ((m = declRe.exec(source)) !== null) {
    const id = m[1]
    if (id === undefined) continue
    if (seen.has(id)) continue
    seen.add(id)
    if (countOccurrences(source, id) <= 1) {
      violations.push(`no-unused: 变量 '${id}' 声明后从未被引用（确定性启发式，真实 lint 由 eslint no-unused-vars 兜底）`)
    }
  }
  return violations
}

/** 子串出现次数（非重叠）。 */
function countOccurrences(source: string, needle: string): number {
  let count = 0
  let idx = source.indexOf(needle)
  while (idx !== -1) {
    count += 1
    idx = source.indexOf(needle, idx + needle.length)
  }
  return count
}

/**
 * naming-convention（语言感知的确定性检查）：
 * - python：`def` 函数名必须 snake_case、`class` 名必须 PascalCase；
 * - typescript / java 等：变量声明必须 camelCase。
 * 示范级启发式；真实落地按语言接 eslint camelcase / checkstyle / pylint naming 规则。
 */
function checkNamingConvention(language: string, source: string): string[] {
  const violations: string[] = []
  if (language === 'python') {
    const defRe = /\bdef\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g
    let m: RegExpExecArray | null
    while ((m = defRe.exec(source)) !== null) {
      const name = m[1]
      if (name === undefined) continue
      if (!/^[a-z][a-z0-9_]*$/.test(name)) {
        violations.push(`naming-convention: 函数 '${name}' 应为 snake_case（python）`)
      }
    }
    const classRe = /\bclass\s+([a-zA-Z_][a-zA-Z0-9_]*)/g
    while ((m = classRe.exec(source)) !== null) {
      const name = m[1]
      if (name === undefined) continue
      if (!/^[A-Z][a-zA-Z0-9]*$/.test(name)) {
        violations.push(`naming-convention: 类 '${name}' 应为 PascalCase（python）`)
      }
    }
    return violations
  }
  const declRe = /\b(?:const|let|var|int|long|double|float|boolean|char|String|List|Map|Set|Object|var)\s+([A-Za-z_$][\w$]*)/g
  let m: RegExpExecArray | null
  while ((m = declRe.exec(source)) !== null) {
    const name = m[1]
    if (name === undefined) continue
    if (!/^[a-z][a-zA-Z0-9]*$/.test(name)) {
      violations.push(`naming-convention: 变量 '${name}' 应为 camelCase（${language}）`)
    }
  }
  return violations
}

/**
 * ── 真实落地路径：从「确定性示范」到「外部工具门禁」────────────────────────
 *
 * 当前 DefaultDevProfileRegistry 已把 typescript 的 lint 求值从正则启发式升级为
 * **真实 eslint 适配器**（eslint-adapter.ts：spawn 仓库根 eslint + `--format json`
 * 解析，os.tmpdir() 临时文件，失败优雅回退正则）。Definition / Consumer / patch
 * 组合零改动。剩余字段与语言的落地按以下三步推进：
 *
 * 1) lintRules → 外部 lint 工具（typescript 已接 eslint，其余同法）
 *    lintRules 是确定性规则 id，与具体工具的规则一一映射，checkLint 内部改为
 *    调用外部工具并解析其输出（同一源码 → 同一违规列表，保持确定性）：
 *      - typescript : 'no-console'  → eslint rule `no-console`            ✅ 已落地
 *                    'no-todo'    → eslint rule `no-warning-comments`     ✅ 已落地
 *                    'no-unused'  → eslint rule `@typescript-eslint/no-unused-vars` ✅ 已落地
 *      - java       : 'no-system-out' → checkstyle `RegexpSinglelineJava` 或 spotless
 *      - python     : 'no-print'    → pylint `print-statement` / ruff `T201`
 *      - go         : 'no-fmt-println' → golangci-lint `forbidigo`
 *    规则求值器从「内置 switch」换成「工具适配器表」：{ ruleId → tool + 参数 }，
 *    输出统一收敛为 LintResult（ok/violations），消费方无感。每接一种语言：
 *    仿 eslint-adapter.ts 写一个 lintWith<tool>()，在 checkLint 里按语言分派，
 *    失败一律返回 null 回退正则（不崩、不 hang，与 gate-l3 的 LLM 降级同范式）。
 *
 * 2) testFramework → 驱动单测执行
 *    profile.testFramework 不再只是标签，Provider 增加 `runTests(language)`：
 *      - vitest : `npx vitest run`            （TS）
 *      - junit5 : `./gradlew test` / `mvn test`（Java，产物 JUnit XML）
 *      - pytest : `pytest -q --junitxml=...`   （Python）
 *    执行结果（通过/失败数/JUnit XML 路径）写入 pipeline.json / GateReport，
 *    供 Dashboard 与编排层读取——「单测跑什么、怎么跑」由 profile 声明，AI 不猜。
 *
 * 3) coverageFloor → 接 L2 覆盖率门禁（确定性，非 LLM）
 *    coverageFloor 直接喂给 @dlc/orc-gate 的 coverage-gate：
 *      - evaluateCoverageGate({ ... }, { gateLine / perRequirementFloor: profile.coverageFloor })
 *      - 或作为 L2 规则字符串参数（如 `test-coverage:<floor>`）进 runL2，违规写
 *        GateReport.l2.violations——与 ac-mapping-coverage 同一条确定性链路，
 *        覆盖率不达标即 flag（V1 report-only）或 block（V2 阻断），不靠 LLM 判断。
 *
 * 4) 每语言一个独立 Provider 插件
 *    当前 3 个 profile 内联在单一 Provider 里（providerName='default-profiles'）。
 *    若各语言要独立演进/独立团队维护，按 seam 替换语义拆开即可：
 *      - providers/typescript.ts / providers/java.ts / providers/python.ts，每个
 *        插件在 apply()/构造里调用 `ctx.devProfiles.register({...})` 自注册；
 *      - patch 按需 insert/disabled 对应行（组合层只改行，内核零改动）；
 *      - 语言寻址（resolve/checkLint）与「每语言一个 Provider」天然契合：
 *        register 以 language 为键，多 Provider 各自注册不同语言不会冲突。
 */
