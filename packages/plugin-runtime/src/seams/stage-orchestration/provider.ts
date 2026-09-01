/**
 * DefaultStageOrchestration — 阶段编排 seam 三件套之二：Provider（实现类）。
 *
 * 内存 Map 注册表：加载即注册 `ctx.stageOrchestration`，构造时预置 dev / code-review /
 * test 三个阶段的合并配置 + 3 个系统级 hook（post 门禁由运行时统一执行，不进 agent）。
 *
 * Provider name = 'default-stages'（经 `providerName()` 自报，与
 * seams/{dev-profile,execution,ai-capability,gate-l3} 同约定）：作为 Service 子类
 * 插件加载（patch 里 loader entry 的 name 指向本文件），fiber 卸载时自动撤销注册。
 *
 * ── 这是 contracts 契约变更之前的 Cordis 骨架示范 ──────────────────────────
 * 三阶段的 rejectToStepKey / basedOn / hooks / agent / promptRef 在真实落地时
 * 迁入 contracts schema（stage-node 加 rejectToStepKey、basedOn；stage-config 加
 * hooks / agent / promptRef），本 seam 作为运行时装配层消费它们。
 *
 * ── 预置三阶段（合并配置，对应 4 个设计点）─────────────────────────────────
 *   develop      agent='execution:mock' promptRef='prompt/dev'
 *               postHooks=['l2:required-artifact-types']        （产物非空门禁）
 *   code-review agent='execution:mock' promptRef='prompt/code-review'
 *               basedOn='develop' prevHooks=['l2:required-artifact-types']
 *               postHooks=['lint:no-console']                   （确定性 lint 门禁）
 *   test        agent='execution:mock' promptRef='prompt/test'
 *               basedOn='code-review' prevHooks=['lint:no-console']
 *               rejectToStepKey='develop'                           （关键演示：测试失败回退开发）
 *               postHooks=['coverage:floor-80']                 （L2 覆盖率门禁）
 *
 * 产物血缘 based_on 链：dev（代码）→ code-review（审查记录）→ test（测试报告），
 * 链尾 test 的测试报告即最终反馈，中间产物（审查记录等）经 resolve(stageId) 可单独查。
 *
 * runPostHooks 按 config.postHooks 顺序执行并汇总 violations；未知 stage 抛错、
 * 未注册的 hook id 记为违规（L2「只严不松」语义，与 dev-profile.checkLint 一致）。
 */
import { Context } from '@deepseek-ai/cordis'
import {
  StageOrchestrationRuntime,
  type StageHook,
  type StageOrchestrationConfig,
} from './definition.js'

/** 预置 3 个阶段的合并配置（agent + promptRef + 回退 + hooks + 产物血缘 basedOn）。 */
const presetStages: StageOrchestrationConfig[] = [
  {
    stageId: 'develop',
    agent: 'execution:mock',
    promptRef: 'prompt/dev',
    // 根阶段：产物血缘链头，无上游（basedOn 缺省）。
    prevHooks: [],
    postHooks: ['l2:required-artifact-types'],
  },
  {
    stageId: 'code-review',
    agent: 'execution:mock',
    promptRef: 'prompt/code-review',
    basedOn: 'develop', // 产物血缘：审查基于 develop 的代码产物
    prevHooks: ['l2:required-artifact-types'], // prev 前置检查：审查前确认上游产物非空
    postHooks: ['lint:no-console'], // post 后置门禁：确定性 lint（系统级，非 agent prompt）
  },
  {
    stageId: 'test',
    agent: 'execution:mock',
    promptRef: 'prompt/test',
    basedOn: 'code-review', // 产物血缘：测试基于审查后的代码
    rejectToStepKey: 'develop', // 关键演示：测试失败回退到 develop（而非 code-review）
    prevHooks: ['lint:no-console'], // prev 前置检查：测试前被测代码无 console
    postHooks: ['coverage:floor-80'], // post 后置门禁：L2 覆盖率下限 80%（确定性）
  },
]

/** 预置 3 个系统级 hook（post 门禁 / prev 前置共用注册表，由运行时调度执行）。 */
const presetHooks: StageHook[] = [
  {
    // 产物非空门禁（L2 层）：阶段必须产出非空产物，空产物即违规。
    id: 'l2:required-artifact-types',
    run: async ({ stageId, artifacts }): Promise<{ ok: boolean; violations: string[] }> => {
      const nonEmpty = artifacts.filter((artifact) => artifact.trim().length > 0)
      if (nonEmpty.length === 0) {
        return {
          ok: false,
          violations: [`l2:required-artifact-types: stage '${stageId}' 未产出任何非空产物（产物非空门禁）`],
        }
      }
      return { ok: true, violations: [] }
    },
  },
  {
    // 确定性 lint 门禁：对产物内容扫描 console.*（同一产物 → 同一违规列表，不依赖 LLM）。
    id: 'lint:no-console',
    run: async ({ stageId, artifacts }): Promise<{ ok: boolean; violations: string[] }> => {
      const violations: string[] = []
      const re = /\bconsole\.(?:log|warn|error|info|debug)\b/g
      for (const artifact of artifacts) {
        let m: RegExpExecArray | null
        while ((m = re.exec(artifact)) !== null) {
          violations.push(`lint:no-console: stage '${stageId}' 产物命中 '${m[0]}'（第 ${lineOf(artifact, m.index)} 行）`)
        }
      }
      return { ok: violations.length === 0, violations }
    },
  },
  {
    // L2 覆盖率门禁（确定性）：从产物内容提取覆盖率数值，低于下限 80 即违规。
    id: 'coverage:floor-80',
    run: async ({ stageId, artifacts }): Promise<{ ok: boolean; violations: string[] }> => {
      const coverage = extractCoverage(artifacts)
      if (coverage === undefined) {
        return {
          ok: false,
          violations: [`coverage:floor-80: stage '${stageId}' 产物中未找到覆盖率数据（期望形如 'coverage: 87%'），无法门禁（只严不松）`],
        }
      }
      if (coverage < 80) {
        return {
          ok: false,
          violations: [`coverage:floor-80: stage '${stageId}' 覆盖率 ${coverage}% < 下限 80%（L2 覆盖率门禁）`],
        }
      }
      return { ok: true, violations: [] }
    },
  },
]

export class DefaultStageOrchestration extends StageOrchestrationRuntime {
  /** key = stageId；value = 注册时的完整合并配置（含 agent / promptRef / rejectToStepKey / hooks / basedOn）。 */
  private readonly stages = new Map<string, StageOrchestrationConfig>()
  /** key = hook id；value = 注册的 hook 实现（prev/post 共用注册表）。 */
  private readonly hooks = new Map<string, StageHook>()

  constructor(ctx: Context) {
    super(ctx)
    for (const hook of presetHooks) {
      this.registerHook(hook)
    }
    for (const stage of presetStages) {
      this.register(stage)
    }
  }

  /** Provider 自报标识：default-stages（与 seams/{dev-profile,execution,ai-capability,gate-l3} 的 providerName 约定一致）。 */
  override providerName(): string {
    return 'default-stages'
  }

  override register(config: StageOrchestrationConfig): void {
    if (this.stages.has(config.stageId)) {
      throw new Error(`stage already registered: ${config.stageId}`)
    }
    this.stages.set(config.stageId, config)
  }

  override resolve(stageId: string): StageOrchestrationConfig | undefined {
    return this.stages.get(stageId)
  }

  override list(): StageOrchestrationConfig[] {
    return [...this.stages.values()]
  }

  override registerHook(hook: StageHook): void {
    if (this.hooks.has(hook.id)) {
      throw new Error(`stage hook already registered: ${hook.id}`)
    }
    this.hooks.set(hook.id, hook)
  }

  override async runPostHooks(
    stageId: string,
    artifacts: string[],
  ): Promise<{ ok: boolean; violations: string[] }> {
    const config = this.resolve(stageId)
    if (config === undefined) {
      // 无法门禁就不能静默放行：未知阶段抛错并列出已注册阶段（与 dev-profile.checkLint 的失败口径一致）。
      throw new Error(
        `stage not registered: '${stageId}' (registered: ${[...this.stages.keys()].join(', ') || 'none'})`,
      )
    }
    const violations: string[] = []
    for (const hookId of config.postHooks) {
      const hook = this.hooks.get(hookId)
      if (hook === undefined) {
        // 门禁缺失不能静默放行：未注册的 hook id 记为违规（只严不松）。
        violations.push(`postHook '${hookId}' 未注册（门禁缺失即违规，拒绝静默降严）`)
        continue
      }
      const result = await hook.run({ stageId, artifacts })
      violations.push(...result.violations)
    }
    return { ok: violations.length === 0, violations }
  }

  override rejectTarget(stageId: string): string | undefined {
    return this.resolve(stageId)?.rejectToStepKey
  }
}

export default DefaultStageOrchestration

/* ─────────────────────────── 确定性 hook 求值辅助 ─────────────────────────── */

/** 命中位置 → 行号（1-based）。 */
function lineOf(source: string, index: number): number {
  return source.slice(0, index).split('\n').length
}

/**
 * 从产物清单提取覆盖率数值：扫描每条产物中形如 `coverage: 87%` / `coverage=87%` /
 * `coverage 87%` 的片段（大小写不敏感），取首个命中；无命中返回 undefined。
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
