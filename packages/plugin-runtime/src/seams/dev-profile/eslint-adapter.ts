/**
 * eslint-adapter.ts — dev-profile seam 的「真实 eslint 适配器」。
 *
 * 这是「接真实 lint 工具」的落地示范：checkLint 对 typescript 不再只用正则启发式，
 * 而是真实 spawn 项目根 `node_modules/.bin/eslint`，把 `--format json` 的输出解析成
 * violations（LintResult 契约不变，见 definition.ts）。java / python 仍走正则启发式
 * （同法接 golangci-lint / pylint 即可，见 provider.ts 末尾「真实落地路径」）。
 *
 * ── 设计：真实工具优先，正则启发式兜底（不崩、不 hang）──────────────────────
 * 1) 若项目根 `node_modules/.bin/eslint` 存在且带 @typescript-eslint 插件 → 真实跑 eslint；
 * 2) 任一环节失败（eslint 不存在 / 无 TS 插件 / spawn 失败 / 超时 / exit 2 配置级错误 /
 *    JSON 解析失败）→ 返回 null，由 provider.checkLint 优雅回退到正则启发式；
 * 3) eslint 正常退出（exit 0 = 干净、exit 1 = 有违规）都算成功——只有配置级致命错误
 *    （exit 2）才回退；单次调用硬超时（ESLINT_TIMEOUT_MS），工具卡死也不会 hang。
 *
 * ── 规则映射：profile.lintRules（确定性规则 id）→ eslint 规则 id ──────────────
 *   no-console → no-console                     （eslint 核心）
 *   no-todo    → no-warning-comments            （eslint 核心：TODO/FIXME 注释）
 *   no-unused  → @typescript-eslint/no-unused-vars（TS 插件）
 * 与 provider.ts 里「真实落地路径」的映射表一致；未映射的规则 id 由 provider 记为违规
 * （L2「只严不松」语义，拒绝静默降严）。
 *
 * ── 为什么用「shim 配置 + 临时文件」而不是直接 --stdin ──────────────────────
 * - 源码写入 os.tmpdir() 的真实临时文件（`mkdtempSync`，finally 清理），不污染 repo；
 * - 临时目录里再写一个 eslint.config.mjs shim：以**绝对路径** import 仓库根的
 *   @typescript-eslint/parser 与 eslint-plugin，只开 profile.lintRules 映射的规则，
 *   不依赖仓库 eslint.config.js（profile 驱动、确定性，规则即 profile 声明）；
 * - 必须用 fs.realpathSync(os.tmpdir())：macOS 上 /tmp → /private/tmp 是符号链接，
 *   不 realpath 时 eslint 会报 "File ignored because outside of base path"。
 *
 * 可选 env 覆盖（与 gate-l3 provider-llm.ts 读 env 的范式一致，不写死路径）：
 *   DLC_ESLINT_BIN —— eslint 可执行文件绝对路径（缺省自动向上查找仓库根）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** eslint 单次调用的硬超时（ms）：工具卡死也不能 hang（与 gate-l3 的 LLM_TIMEOUT_MS 同范式）。 */
const ESLINT_TIMEOUT_MS = 15_000
/** eslint --format json 输出可能内嵌完整源码（source 字段），stdout 上限放宽到 10MB。 */
const MAX_BUFFER = 10 * 1024 * 1024

/** profile.lintRules（确定性规则 id）→ eslint 规则 id 的映射（typescript）。 */
export const TS_ESLINT_RULE_MAP: Readonly<Record<string, string>> = {
  'no-console': 'no-console',
  'no-todo': 'no-warning-comments',
  'no-unused': '@typescript-eslint/no-unused-vars',
}

/** eslint 所在仓库根（node_modules/.bin/eslint 的上一级），供解析 TS 插件/parser。 */
interface EslintInstall {
  bin: string
  root: string
}

let cachedInstall: EslintInstall | undefined

/**
 * 解析 eslint 安装位置（惰性缓存）：
 * 1) env DLC_ESLINT_BIN 优先（显式覆盖，不写死路径）；
 * 2) 否则从本文件目录向上查找第一个同时具备 eslint 可执行文件 + @typescript-eslint
 *    parser/plugin 的目录（仓库根）。
 * 返回 undefined 表示不可用（调用方回退正则启发式）。
 */
export function resolveEslintInstall(): EslintInstall | undefined {
  if (cachedInstall !== undefined) return cachedInstall
  const envBin = process.env.DLC_ESLINT_BIN
  if (envBin !== undefined && envBin.trim() !== '' && existsSync(envBin)) {
    const root = dirname(dirname(dirname(envBin)))
    cachedInstall = { bin: envBin, root }
    return cachedInstall
  }
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  let dir = moduleDir
  for (;;) {
    const bin = join(dir, 'node_modules', '.bin', 'eslint')
    if (existsSync(bin) && hasTypeScriptEslint(dir)) {
      cachedInstall = { bin, root: dir }
      return cachedInstall
    }
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/** 仓库根是否装了 @typescript-eslint 的 parser 与 plugin（缺任一 → 无法真实跑 TS lint）。 */
function hasTypeScriptEslint(root: string): boolean {
  return (
    existsSync(join(root, 'node_modules', '@typescript-eslint', 'parser', 'dist', 'index.js')) &&
    existsSync(join(root, 'node_modules', '@typescript-eslint', 'eslint-plugin', 'dist', 'index.js'))
  )
}

/**
 * 真实 eslint lint：对 typescript 源码跑 `eslint --format json`，返回违规列表；
 * 不可用 / 失败返回 null（由 provider.checkLint 回退正则启发式）。
 *
 * 只检查 profile.lintRules 中能映射到 eslint 的规则（规则即 profile 声明）；
 * 未映射规则由 provider 单独记为违规。eslint 正常退出（exit 0/1）即成功，
 * exit 2（配置级致命错误）或 spawn/超时/解析失败 → null。
 */
export function lintWithEslint(source: string, lintRules: readonly string[]): string[] | null {
  try {
    const install = resolveEslintInstall()
    if (install === undefined) return null
    const mapped = lintRules
      .filter((rule): rule is string => rule in TS_ESLINT_RULE_MAP)
      .map((rule) => [TS_ESLINT_RULE_MAP[rule] ?? rule, 'error'] as const)
    if (mapped.length === 0) return [] // 无可映射规则 → 无检查项 → 零违规（未映射部分由 provider 兜）

    // 临时目录（os.tmpdir()，realpath 规避 macOS /tmp → /private/tmp 符号链接）。
    const tmpBase = realpathSync(tmpdir())
    const tmpDir = mkdtempSync(join(tmpBase, 'dlc-eslint-'))
    const sourcePath = join(tmpDir, 'source.ts')
    const configPath = join(tmpDir, 'eslint.config.mjs')
    try {
      writeFileSync(sourcePath, source, 'utf8')
      writeFileSync(
        configPath,
        buildShimConfig(join(install.root, 'node_modules', '@typescript-eslint', 'parser', 'dist', 'index.js'), join(install.root, 'node_modules', '@typescript-eslint', 'eslint-plugin', 'dist', 'index.js'), mapped),
        'utf8',
      )
      const result = spawnSync(
        install.bin,
        ['--config', configPath, '--format', 'json', sourcePath],
        { cwd: tmpDir, encoding: 'utf8', timeout: ESLINT_TIMEOUT_MS, maxBuffer: MAX_BUFFER },
      )
      // spawn 失败 / 超时被杀 / 配置级致命错误（exit 2）→ 回退正则启发式。
      if (result.error !== undefined || result.signal !== null || result.status === null || result.status === 2) {
        return null
      }
      return parseEslintJson(typeof result.stdout === 'string' ? result.stdout : '')
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  } catch {
    // 任何意外（tmpdir 不可写、mkdtemp 失败等）都不崩：回退正则启发式。
    return null
  }
}

/** eslint --format json 的最小消息形状（只取需要的字段）。 */
interface EslintMessage {
  ruleId: string | null
  fatal?: boolean
  message: string
  line?: number
}

/** 解析 `eslint --format json` 输出 → 违规列表；结构非法返回 null（调用方回退）。 */
function parseEslintJson(stdout: string): string[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) return null
  const violations: string[] = []
  for (const entry of parsed) {
    if (typeof entry !== 'object' || entry === null) continue
    const messages = (entry as { messages?: unknown }).messages
    if (!Array.isArray(messages)) continue
    for (const item of messages) {
      const message = item as EslintMessage
      if (typeof message.message !== 'string') continue
      // 跳过无规则归属的提示（如 "File ignored because outside of base path"）：
      // 只收真 lint 发现（有 ruleId）或解析致命错误（fatal）。
      if (message.ruleId === null && message.fatal !== true) continue
      const rule = message.ruleId ?? 'eslint-fatal'
      const line = typeof message.line === 'number' ? String(message.line) : '?'
      violations.push(`${rule}: ${message.message} (line ${line})`)
    }
  }
  return violations
}

/** 生成临时 eslint.config.mjs（shim）：绝对路径 import TS parser/plugin，只开映射规则。 */
function buildShimConfig(parserPath: string, pluginPath: string, rules: readonly (readonly [string, string])[]): string {
  const rulesText = rules.map(([rule, severity]) => `${JSON.stringify(rule)}: ${JSON.stringify(severity)}`).join(', ')
  return [
    `import parser from ${JSON.stringify(parserPath)}`,
    `import tsPlugin from ${JSON.stringify(pluginPath)}`,
    'export default [',
    '  {',
    "    files: ['**/*.ts'],",
    "    languageOptions: { parser, parserOptions: { ecmaVersion: 'latest', sourceType: 'module' } },",
    "    plugins: { '@typescript-eslint': tsPlugin },",
    `    rules: { ${rulesText} },`,
    '  },',
    ']',
    '',
  ].join('\n')
}
