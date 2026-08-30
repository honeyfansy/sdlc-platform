/**
 * GateL3Evaluator — 门禁 L3 评估器 seam 的 Definition（抽象 Service 子类）。
 *
 * seam 三件套之一：Definition 只声明 `ctx.gateL3` 的接口契约，不携带任何实现。
 * Provider（实现类，见 provider-l3.ts / provider-mock.ts / provider-llm-stub.ts）加载即注册
 * `ctx.gateL3`；Consumer（consumer.ts）通过 `inject: ['gateL3']` 依赖就绪后使用它。
 * 替换 Provider = patch 里换一行 name，Definition 与 Consumer 零改动。
 *
 * 契约对齐 @dlc/orc-gate 的 L3Evaluator 接缝（evaluate(input: L3EvaluationInput):
 * Promise<L3Evaluation>），使现有真实评估器可直接作为 Provider 接入，无需二次适配：
 * @dlc/orc-gate 的 MockEvaluator 为确定性实现（同一输入 → 同一输出），真实 LLM 待后续接。
 *
 * `providerName(): string`：Provider 自报标识（mock-l3 / mock / llm-gate-l3-stub），
 * 用于日志与可追溯性。注：不能叫 `name()` —— vendored cordis 的 `Service` 基类已声明并
 * 赋值 `name: string`（`super(ctx,'gateL3')` 时 `this.name='gateL3'`），同名方法运行期被
 * 自有属性遮蔽、类型期触发 TS2416，故用 `providerName()`（语义一致，仅规避基类属性冲突）。
 *
 * L3 语义：LLM 标志层 —— 标记风险但不阻断（区别于 L1 脚本 / L2 规则引擎）。
 */
import { Context, Service } from '@deepseek-ai/cordis'
import type { L3Evaluation, L3EvaluationInput } from '@dlc/orc-gate'

/** 类型化 `ctx.gateL3` 访问（TS 声明合并）。 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    gateL3: GateL3Evaluator
  }
}

/** GateL3Evaluator seam 的实现契约（与 @dlc/orc-gate 的 L3Evaluator 对齐）。 */
export abstract class GateL3Evaluator extends Service {
  constructor(ctx: Context) {
    super(ctx, 'gateL3')
  }

  /**
   * Provider 自报标识（如 'mock-l3' / 'mock' / 'llm-gate-l3-stub'），实现方必须与行为一致。
   * （规格原为 `name()`，与 `Service.name: string` 属性冲突，见文件头注释。）
   */
  abstract providerName(): string

  /**
   * 对某阶段的产物做一次 L3 门禁评估。契约 = @dlc/orc-gate 的 L3Evaluator：
   * `evaluate(input: L3EvaluationInput): Promise<L3Evaluation>`。resolve 确定性结果结构；
   * reject = 评估失败。真实 LLM 评估放后续阶段，当前默认走 MockEvaluator。
   */
  abstract evaluate(input: L3EvaluationInput): Promise<L3Evaluation>
}
