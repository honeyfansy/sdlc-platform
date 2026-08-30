/**
 * DevLoopRuntime — AI 小循环 seam 的 Definition（抽象 Service 子类）。
 *
 * seam 三件套之一：Definition 只声明 `ctx.devLoop` 的接口契约，不携带任何实现。
 * Provider（实现类，见 provider.ts）加载即注册 `ctx.devLoop`；Consumer（consumer.ts）
 * 通过 `inject: ['devLoop']` 依赖就绪后使用。替换 Provider = patch 里换一行 name，
 * Definition 与 Consumer 零改动。
 *
 * ── 回答「WBS 4.4：开发阶段内部的 AI 自我驱动小循环，如何落地」────────────
 * AI 小循环 = **阶段内部**的 Implement → 独立 Reviewer → AI Test 三步闭环：
 *   1) implement —— AI 产出代码（真实落地接 execution seam 的 Provider，见 provider.ts）；
 *   2) review —— 独立 Reviewer 审查（真实落地接 gate-l3 的 L3 评估做 review 判定，
 *      evaluate 返回 score / risk / flagged；或独立 Reviewer agent）；
 *   3) test —— AI Test 跑测试（真实落地接测试执行体 / orc-flow 测试阶段）。
 *
 * 失败语义（本 seam 的核心契约）：
 *   - 任一非 implement 步骤失败 → **失败回流重试**：整个小循环回到 implement 重新来，
 *     iterations + 1 —— 与 orc-flow 的 maxRollbacks 思想同源（重试有次数上限，防死循环）；
 *   - 达到 maxIterations 上限仍未通过 → 按 `backToSpecOn` 判定是否「严重失败」：
 *       review-fail / test-fail 命中 → `backToSpec = true`（Back to Spec，提请人工介入，
 *       需求级返工）；never → 不回 Spec（仅记录失败，交由人工另行决策）。
 *     注：implement 是确定性成功（小循环内不因实现失败回流——实现失败属于执行体故障，
 *     走 execution seam 自身的重试，不在此层）。
 *
 * `providerName(): string`：Provider 自报标识（如 'default-dev-loop'），用于日志与
 * 可追溯性。注：不能叫 `name()` —— vendored cordis 的 `Service` 基类已声明并赋值
 * `name: string`（`super(ctx,'devLoop')` 时 `this.name='devLoop'`），同名方法运行期被
 * 自有属性遮蔽、类型期触发 TS2416，故用 `providerName()`（约定与
 * seams/{execution,dev-profile,ai-capability,gate-l3,stage-orchestration} 一致）。
 */
import { Context, Service } from '@deepseek-ai/cordis'

/** 小循环单步的执行结果（implement / review / test 共用）。 */
export interface LoopStepResult {
  /** 本步是否通过（false = 触发失败回流重试）。 */
  ok: boolean
  /** 本步的确定性摘要（供日志与可追溯性，如 'review: 独立 Reviewer 通过'）。 */
  summary: string
}

/** AI 小循环的配置：重试上限 + 严重失败的 Back-to-Spec 判定。 */
export interface DevLoopConfig {
  /** 回流重试次数上限（对应 orc-flow maxRollbacks 思想；>= 1，防死循环）。 */
  maxIterations: number
  /**
   * 达到 maxIterations 仍未通过时，哪种失败算「严重失败 → Back to Spec 提请人工」：
   *   - 'review-fail'：review 判定失败 → backToSpec = true；
   *   - 'test-fail'  ：test 判定失败   → backToSpec = true；
   *   - 'never'      ：任何失败都不回 Spec（仅记录失败，人工另行决策）。
   */
  backToSpecOn: 'review-fail' | 'test-fail' | 'never'
}

/** run() 的结果：整个小循环的成败、迭代次数、逐步轨迹与是否 Back to Spec。 */
export interface DevLoopRunResult {
  /** 是否在 maxIterations 内三步全过。 */
  ok: boolean
  /** 实际迭代轮数（1 起；ok=true 时为通过的那一轮）。 */
  iterations: number
  /** 逐步轨迹（如 ['implement','review','test']；失败回流会重复 implement/review 前缀）。 */
  steps: string[]
  /** 严重失败判定：true = Back to Spec（提请人工，需求级返工）。 */
  backToSpec: boolean
}

/** 类型化 `ctx.devLoop` 访问（TS 声明合并）。 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    devLoop: DevLoopRuntime
  }
}

/** AI 小循环 seam 的实现契约：一次 run = 一个 implement→review→test 小循环。 */
export abstract class DevLoopRuntime extends Service {
  constructor(ctx: Context) {
    super(ctx, 'devLoop')
  }

  /**
   * Provider 自报标识（如 'default-dev-loop'），用于日志与可追溯性。
   * （规格原为 `name()`，与 `Service.name: string` 属性冲突，见文件头注释。）
   */
  abstract providerName(): string

  /**
   * 跑一个 AI 小循环：按 config 的 maxIterations / backToSpecOn 执行
   * implement → review → test，失败回流重试，超限按 backToSpecOn 判定 Back to Spec。
   * resolve 确定性结果结构；reject = 循环执行故障（非判定失败）。
   */
  abstract run(config: DevLoopConfig): Promise<DevLoopRunResult>
}
