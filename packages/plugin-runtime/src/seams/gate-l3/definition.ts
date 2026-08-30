/**
 * GateL3Evaluator — 门禁 L3 评估器 seam 的 Definition（抽象 Service 子类）。
 *
 * seam 三件套之一：Definition 只声明 `ctx.gateL3` 的接口契约，不携带任何实现。
 * Provider（实现类，见 provider-mock.ts / provider-llm-stub.ts）加载即注册
 * `ctx.gateL3`；Consumer（consumer.ts）通过 `inject: ['gateL3']` 依赖就绪后使用它。
 * 替换 Provider = patch 里换一行 name，Definition 与 Consumer 零改动。
 *
 * 与 seam-example 的差异（与 src/seams/execution 同约定）：
 *  - `providerName(): string`：Provider 自报标识（mock / llm-gate-l3-stub），用于日志与可追溯性。
 *    注：规格原写 `name(): string`，但 vendored cordis 的 `Service` 基类已声明并赋值
 *    `name: string`（`super(ctx,'gateL3')` 时 `this.name='gateL3'`），同名方法在
 *    运行期被自有属性遮蔽（`gateL3.name` 是字符串而非函数）、类型期触发 TS2416，
 *    故改为 `providerName()` —— 语义与规格一致，仅规避基类属性冲突（见遗留问题）。
 *  - evaluate 契约按规格内联签名：`{ stageId, artifacts? }` → `{ score, risk, flagged }`。
 *
 * L3 语义：LLM 标志层 —— 标记风险但不阻断（区别于 L1 脚本 / L2 规则引擎）。
 */
import { Context, Service } from '@deepseek-ai/cordis'

/** 类型化 `ctx.gateL3` 访问（TS 声明合并）。 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    gateL3: GateL3Evaluator
  }
}

/** GateL3Evaluator seam 的实现契约。 */
export abstract class GateL3Evaluator extends Service {
  constructor(ctx: Context) {
    super(ctx, 'gateL3')
  }

  /**
   * Provider 自报标识（如 'mock' / 'llm-gate-l3-stub'）。
   * （规格原为 `name()`，与 `Service.name: string` 属性冲突，见文件头注释。）
   */
  abstract providerName(): string

  /**
   * 对某阶段的产物做一次 L3 门禁评估。契约要求 resolve 一个确定性的结果结构；
   * reject = 评估失败。真实 LLM 评估放阶段 2，当前提供 mock / llm-stub 实现。
   */
  abstract evaluate(input: {
    stageId: string
    artifacts?: string[]
  }): Promise<{ score: number; risk: 'low' | 'medium' | 'high'; flagged: boolean }>
}
