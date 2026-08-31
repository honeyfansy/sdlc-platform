/**
 * DefaultHookRuntime — 「hook 执行」seam 三件套之二：Provider（实现类）。
 *
 * 内存 Map 注册表：加载即注册 `ctx.hooks`，构造时预置 6 个确定性 hook（3 个基础 + 3 个门禁
 * gate:l1/l2/l3）。hook 自报 phase，`runHooks(phase, stageId, input)` 按 phase 统一调度执行并
 * 汇总 violations —— 系统级门禁，不塞进 agent。
 *
 * Provider name = 'default-hooks'（经 `providerName()` 自报，与 seams/
 * {dev-profile,execution,ai-capability,gate-l3,stage-orchestration} 同约定）：作为
 * Service 子类插件加载（patch 里 loader entry 的 name 指向本文件），fiber 卸载时
 * 自动撤销注册。
 *
 * ── 这是 contracts `prevHooks` / `postHooks` 字段的运行时执行器 ──────────────
 * contracts 的 StageConfig.prevHooks / postHooks 是**声明**（hook id 列表），本 seam
 * 是**执行**：hook 按 id + phase 注册，编排层按阶段配置取出 hook id 列表后经
 * `runHooks(phase, ...)` 统一执行。真实落地时 orc-flow 的 runStage：
 *   - 产物生成前：对 stage.prevHooks 逐个执行（`runHooks('pre', stageId, { artifacts: 上游产物 })`），
 *     不 ok → 阻断（StageResult.status='GATE_BLOCKED'），不进入执行体；
 *   - 产物生成后：对 stage.postHooks 逐个执行（`runHooks('post', stageId, { artifacts, source })`），
 *     不 ok → 阻断（可回退 rejectToStepKey / 打回重做）；
 *   - hook 实现可接 dev-profile 的 checkLint（确定性 lint）、eslint 适配器
 *     （typescript 已接真实 eslint）、覆盖率门禁（coverage:floor-80）等确定性门禁。
 *
 * ── 预置 6 个确定性 hook（同一输入 → 同一违规列表，不依赖 LLM）───────────────
 *   基础 3 个：
 *   lint:no-console        phase='post'  源码/产物含 console.log 即违规（确定性 lint）
 *   coverage:floor-80      phase='post'  从 artifacts 解析 `coverage: NN%`，<80 即违规；
 *                                        解析不到覆盖率数据也违规（L2「只严不松」）
 *   pre:upstream-artifacts phase='pre'   artifacts 为空即违规「上游产物缺失」（前置检查）
 *   门禁 3 个（缺口③：L1/L2/L3 封装成可组装校验 hook，import @dlc/orc-gate ——
 *   plugin-runtime 的 DEP_RULES（AT-1 依赖边界）已允许 import orc-gate）：
 *   gate:l1  phase='post'  L1 metaHeader 校验（文本须含 type/stage/generated_at/contractVersion
 *                         字样 + 契约版本兼容；JSON 产物复用 runL1 深校验），违规可阻断
 *   gate:l2  phase='post'  L2 规则子集（默认 git-engineering-completeness：缺 repo/branch/
 *                         架构 schema 声明即违规；可配 required-artifact-types），违规可阻断
 *   gate:l3  phase='post'  L3 评估（l3-rules-v1 规则集，只标记不阻断：ok 恒 true，violations
 *                         标记风险供人裁决；注意 runHooks 聚合会把其 violations 计入整体判定，
 *                         纯标志场景应把 gate:l3 摘出阻断判定，见 gate-hook.ts 文件头边界说明）
 *
 * runHooks 按 phase 过滤注册表、按注册顺序逐个执行并汇总 violations；任一 hook 不
 * ok（产生 violations）→ 整体 ok=false，即「可阻断」语义。未注册该 phase 的 hook →
 * 空 violations、ok=true（阶段配置决定是否需要门禁）。
 */
import { Context } from '@deepseek-ai/cordis'
import { createGateHooks } from '@dlc/orc-gate'
import type { HookRuntime as OrcHookRuntime } from '@dlc/contracts-internal'
import { HookRuntime, type StageHook } from './definition.js'

/** 预置 6 个确定性 hook（prev 前置 / post 后置门禁共用注册表，由运行时按 phase 调度）。 */
const presetHooks: StageHook[] = [
  // 门禁 hook 化（缺口③）：L1/L2/L3 封装成可组装校验 hook（默认 phase='post'，可经
  // createGateHooks options 指定 'pre' 作 prev hook）。结构等价于 StageHook（GateHook 本地声明）。
  ...createGateHooks(),
  {
    // post 后置 lint 门禁：源码含 console.log 即违规（确定性，不依赖 LLM）。
    id: 'lint:no-console',
    phase: 'post',
    run: async ({ stageId, artifacts, source }): Promise<{ ok: boolean; violations: string[] }> => {
      const violations: string[] = []
      const re = /\bconsole\.(?:log|warn|error|info|debug)\b/g
      // 优先扫描显式传入的 source（lint 对象）；未传则回退扫描产物内容（同样确定性）。
      const texts = source !== undefined ? [source] : artifacts
      for (const text of texts) {
        let m: RegExpExecArray | null
        while ((m = re.exec(text)) !== null) {
          violations.push(`lint:no-console: stage '${stageId}' 命中 '${m[0]}'（第 ${lineOf(text, m.index)} 行）`)
        }
      }
      return { ok: violations.length === 0, violations }
    },
  },
  {
    // post 后置覆盖率门禁：从 artifacts 解析 `coverage: NN%`，<80 即违规；
    // 解析不到覆盖率数据同样违规（无法门禁就不能静默放行，L2「只严不松」）。
    id: 'coverage:floor-80',
    phase: 'post',
    run: async ({ stageId, artifacts }): Promise<{ ok: boolean; violations: string[] }> => {
      const coverage = extractCoverage(artifacts)
      if (coverage === undefined) {
        return {
          ok: false,
          violations: [
            `coverage:floor-80: stage '${stageId}' 产物中未找到覆盖率数据（期望形如 'coverage: 87%'），无法门禁（只严不松）`,
          ],
        }
      }
      if (coverage < 80) {
        return {
          ok: false,
          violations: [`coverage:floor-80: stage '${stageId}' 覆盖率 ${coverage}% < 下限 80%（L2 覆盖率门禁，可阻断）`],
        }
      }
      return { ok: true, violations: [] }
    },
  },
  {
    // pre 前置检查：阶段开始前确认上游产物就位，空产物即违规「上游产物缺失」（可阻断启动）。
    id: 'pre:upstream-artifacts',
    phase: 'pre',
    run: async ({ stageId, artifacts }): Promise<{ ok: boolean; violations: string[] }> => {
      const nonEmpty = artifacts.filter((artifact) => artifact.trim().length > 0)
      if (nonEmpty.length === 0) {
        return {
          ok: false,
          violations: [`pre:upstream-artifacts: stage '${stageId}' 上游产物缺失（artifacts 为空），阻断阶段启动`],
        }
      }
      return { ok: true, violations: [] }
    },
  },
]

/** 显式 implements contracts-internal 的 HookRuntime 接缝（编排层 orc-flow 只依赖该接缝，AT-1 解耦）。 */
export class DefaultHookRuntime extends HookRuntime implements OrcHookRuntime {
  /** key = hook id；value = 注册的 hook 实现（prev/post 共用注册表，phase 在 hook 自身上）。 */
  private readonly hooks = new Map<string, StageHook>()

  constructor(ctx: Context) {
    super(ctx)
    for (const hook of presetHooks) {
      this.register(hook)
    }
  }

  /** Provider 自报标识：default-hooks（与 seams/{dev-profile,execution,ai-capability,gate-l3,stage-orchestration} 的 providerName 约定一致）。 */
  override providerName(): string {
    return 'default-hooks'
  }

  override register(hook: StageHook): void {
    if (this.hooks.has(hook.id)) {
      throw new Error(`hook already registered: ${hook.id}`)
    }
    this.hooks.set(hook.id, hook)
  }

  override list(): StageHook[] {
    return [...this.hooks.values()]
  }

  override async runHooks(
    phase: 'pre' | 'post',
    stageId: string,
    input: { artifacts: string[]; source?: string },
  ): Promise<{ ok: boolean; violations: string[] }> {
    const violations: string[] = []
    // 按注册顺序执行该 phase 的全部 hook（Map 保持插入序）；任一 hook 产生违规 → 整体不 ok（可阻断）。
    for (const hook of this.hooks.values()) {
      if (hook.phase !== phase) continue
      const result = await hook.run({ stageId, ...input })
      violations.push(...result.violations)
    }
    return { ok: violations.length === 0, violations }
  }
}

export default DefaultHookRuntime

/* ─────────────────────────── 确定性 hook 求值辅助 ─────────────────────────── */

/** 命中位置 → 行号（1-based）。 */
function lineOf(source: string, index: number): number {
  return source.slice(0, index).split('\n').length
}

/**
 * 从产物清单提取覆盖率数值：扫描每条产物中形如 `coverage: 87%` / `coverage=87%` /
 * `coverage 87%` 的片段（大小写不敏感），取首个命中；无命中返回 undefined。
 * 与 stage-orchestration seam 的 extractCoverage 同口径（确定性，两处可合并为
 * 公共工具，但按「seam 独立可拆装」约定各自内联，保持零跨 seam 依赖）。
 */
function extractCoverage(artifacts: string[]): number | undefined {
  const re = /coverage[^0-9]*(\d+(?:\.\d+)?)\s*%/i
  for (const artifact of artifacts) {
    const m = re.exec(artifact)
    if (m?.[1] !== undefined) {
      const value = Number(m[1])
      if (Number.isFinite(value)) return value
    }
  }
  return undefined
}
