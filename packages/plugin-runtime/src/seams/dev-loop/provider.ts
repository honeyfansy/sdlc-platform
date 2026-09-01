/**
 * DefaultDevLoopRuntime — AI 小循环 seam 三件套之二：Provider（实现类）。
 *
 * 实现「阶段内部的 AI 自我驱动小循环」：一次 run(config) 跑完
 * **implement → review → test** 三步，失败回流重试（iterations + 1），
 * 达到 maxIterations 仍未通过 → 按 backToSpecOn 判定「严重失败 Back to Spec」。
 *
 * Provider name = 'default-dev-loop'（经 `providerName()` 自报，与
 * seams/{execution,dev-profile,ai-capability,gate-l3,stage-orchestration} 同约定）：
 * 作为 Service 子类插件加载（patch 里 loader entry 的 name 指向本文件），
 * `super(ctx, 'devLoop')` 在 fiber 激活时注册 `ctx.devLoop`，卸载时自动撤销。
 *
 * ── 确定性判定（reviewPass / testPass 构造参数，缺省 true）──────────────────
 * 本 Provider 的 review / test 判定用构造参数注入（缺省确定性通过），**不用
 * Math.random**——保证同一输入 → 同一输出（同一配置 → 同一 steps/backToSpec），
 * 可单测、可演示。两条演示路径：
 *   1) 缺省（reviewPass=true, testPass=true）→ 一次通过，iterations=1；
 *   2) reviewPass=false → review 持续失败 → 回流重试至 maxIterations → backToSpec=true。
 * 真实落地时 review / test 判定不来自构造参数，而是来自独立 Reviewer / gate-l3
 * （见文件末尾「真实落地路径」）——本 Provider 保持同一 run 契约，只换判定来源。
 *
 * ── 三步语义 ──────────────────────────────────────────────────────────────
 *   implement —— 确定性成功（小循环内实现不失败；真实实现故障走 execution seam
 *                自身的重试，不在此层回流）；
 *   review    —— 独立 Reviewer 判定（可注入；失败 → 回流重试）；
 *   test      —— AI Test 判定（可注入；失败 → 回流重试）。
 * 失败回流 = 整个小循环回到 implement 重新来，iterations + 1（上限 maxIterations，
 * 对应 orc-flow maxRollbacks 思想——重试有次数上限，防 AI 死循环空转）。
 */
import { Context } from '@deepseek-ai/cordis'
import {
  DevLoopRuntime,
  type DevLoopConfig,
  type DevLoopRunResult,
  type LoopStepResult,
} from './definition.js'

/** 构造参数：review / test 的确定性判定开关（缺省 true = 通过）。 */
export interface DevLoopOptions {
  /** review 判定：false = 独立 Reviewer 确定性不通过（演示失败回流用）。 */
  reviewPass?: boolean
  /** test 判定：false = AI Test 确定性不通过（演示失败回流用）。 */
  testPass?: boolean
}

export class DefaultDevLoopRuntime extends DevLoopRuntime {
  private readonly reviewPass: boolean
  private readonly testPass: boolean

  constructor(ctx: Context, options: DevLoopOptions = {}) {
    super(ctx)
    this.reviewPass = options.reviewPass ?? true
    this.testPass = options.testPass ?? true
  }

  /** Provider 自报标识：default-dev-loop（与其它 seam 的 providerName 约定一致）。 */
  override providerName(): string {
    return 'default-dev-loop'
  }

  /**
   * 跑一个 implement→review→test 小循环：
   *   三步全过 → ok=true（iterations=通过轮数，backToSpec=false）；
   *   任一步失败 → 回流重试（iterations+1）；达到 maxIterations 仍未通过 →
   *   按 backToSpecOn 判定 backToSpec（review-fail/test-fail 命中 = 严重失败回 Spec）。
   */
  override async run(config: DevLoopConfig): Promise<DevLoopRunResult> {
    const { maxIterations, backToSpecOn } = config
    if (!Number.isInteger(maxIterations) || maxIterations < 1) {
      // 只严不松：非法上限直接抛错，绝不静默按 0 次重试放行或死循环。
      throw new Error(`devLoop: maxIterations must be a positive integer, got ${JSON.stringify(maxIterations)}`)
    }
    const steps: string[] = []
    let iterations = 0
    // 记录最近一次失败的步骤（超限时按它对照 backToSpecOn 判严重失败）。
    let lastFailedStep: 'review' | 'test' | undefined

    while (iterations < maxIterations) {
      iterations += 1

      // 1) implement：确定性成功（真实落地接 execution seam 的 Provider；实现故障
      //    属执行体自身问题，走 execution 的重试，不在小循环内回流）。
      steps.push('implement')
      this.implement()

      // 2) review：独立 Reviewer 判定（可注入判定，缺省确定性通过）。
      steps.push('review')
      if (!this.review().ok) {
        lastFailedStep = 'review'
        continue // 失败 → 回流重试（回到 implement 重新来）
      }

      // 3) test：AI Test 判定（可注入判定，缺省确定性通过）。
      steps.push('test')
      if (!this.test().ok) {
        lastFailedStep = 'test'
        continue // 失败 → 回流重试
      }

      // 三步全过 → 小循环成功（backToSpec 恒为 false：无严重失败）。
      return { ok: true, iterations, steps, backToSpec: false }
    }

    // 达到 maxIterations 仍未通过：按 backToSpecOn 判定「严重失败 Back to Spec」。
    // 命中声明的失败类型 → backToSpec=true（提请人工，需求级返工）；never → false。
    const backToSpec =
      backToSpecOn !== 'never' &&
      ((backToSpecOn === 'review-fail' && lastFailedStep === 'review') ||
        (backToSpecOn === 'test-fail' && lastFailedStep === 'test'))
    return { ok: false, iterations, steps, backToSpec }
  }

  /* ─────────────────────────── 三步的确定性判定 ─────────────────────────── */

  /** implement：确定性成功（构造产物；真实落地接 execution seam 的 Provider）。 */
  private implement(): LoopStepResult {
    return { ok: true, summary: 'implement: 代码产物已生成（确定性成功）' }
  }

  /** review：独立 Reviewer 判定（构造参数注入；真实落地接 gate-l3 的 L3 评估）。 */
  private review(): LoopStepResult {
    return this.reviewPass
      ? { ok: true, summary: 'review: 独立 Reviewer 通过（确定性判定）' }
      : { ok: false, summary: 'review: 独立 Reviewer 判定不通过（确定性判定）' }
  }

  /** test：AI Test 判定（构造参数注入；真实落地接测试执行体 / orc-flow 测试阶段）。 */
  private test(): LoopStepResult {
    return this.testPass
      ? { ok: true, summary: 'test: AI Test 通过（确定性判定）' }
      : { ok: false, summary: 'test: AI Test 判定不通过（确定性判定）' }
  }
}

export default DefaultDevLoopRuntime

/**
 * ── 真实落地路径：从「确定性判定」到「真实判定来源」────────────────────────
 *
 * 当前 DefaultDevLoopRuntime 的 review / test 判定是构造参数注入的布尔开关
 * （确定性、可单测、可演示）。真实落地时判定来源替换为（Definition / Consumer /
 * patch 组合零改动，只换 Provider 内部实现）：
 *
 * 1) implement → execution seam 的 Provider
 *    小循环的 implement 步骤调用 `ctx.execution.executeStage(...)`（provider-openhands /
 *    provider-mock 等），把 AI 生成的代码产物写回 artifact-storage；产物 metaHeader
 *    登记 based_on（需求产物），保证 traceability。
 *
 * 2) review → gate-l3 的 L3 评估（独立 Reviewer）
 *    review 步骤调用 `ctx.gateL3.evaluate(input)`（L3EvaluationInput：stageId='develop'、
 *    artifacts=[代码产物]），evaluate 返回 `{ score, risk, flagged, reasoning }`：
 *      - flagged=false / risk 非 high → reviewPass = true；
 *      - flagged=true / risk=high  → reviewPass = false（回流重试）。
 *    独立 Reviewer = gate-l3 的 Provider 即「独立」：审查判定与实现体分离，防
 *    「实现者自审自过」。也可以替换为独立 Reviewer agent（另一 Provider）。
 *
 * 3) test → AI Test 执行体 / orc-flow 测试阶段
 *    test 步骤跑测试套件（vitest / junit5 / pytest，按 dev-profile 的 testFramework
 *    声明）或接 orc-flow 的测试阶段；失败/覆盖率不达标 → testPass = false。
 *
 * 4) 失败回流与上限 → 与 orc-flow maxRollbacks 对齐
 *    失败回流重试上限 maxIterations 与 orc-flow 的 maxRollbacks 思想同源；超限仍
 *    失败 → backToSpec=true 时**提请人工**（记入 pipeline.json / 编排层决策记录），
 *    由人决定回 Spec（需求级返工）还是人工修补——AI 不无限自旋，也不静默降级。
 */
