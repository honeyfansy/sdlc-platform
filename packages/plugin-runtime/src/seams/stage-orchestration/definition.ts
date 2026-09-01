/**
 * StageOrchestrationRuntime — 阶段编排配置 seam 的 Definition（抽象 Service 子类）。
 *
 * seam 三件套之一：Definition 只声明 `ctx.stageOrchestration` 的接口契约，不携带任何实现。
 * Provider（实现类，见 provider.ts）加载即注册 `ctx.stageOrchestration`；Consumer（consumer.ts）
 * 通过 `inject: ['stageOrchestration']` 依赖就绪后使用。替换 Provider = patch 里换一行 name，
 * Definition 与 Consumer 零改动。
 *
 * ── 这是 contracts 契约变更之前的 Cordis 骨架示范 ──────────────────────────
 * 本 seam 承载的 4 个设计点（回退 / 产物血缘 / prev-post hook / agent+prompt），
 * 在真实落地时都会迁入 contracts schema：
 *   - stage-node 增加 `rejectToStepKey`（回退目标阶段）、`basedOn`（产物血缘上游）；
 *   - stage-config 增加 `hooks`（prev/post 门禁声明）、`agent`（执行体 provider id）、
 *     `promptRef`（提示词引用）。
 * 在此之前，本 seam 用纯运行时装配把上述字段先跑通（可运行代码而非文档），
 * 作为「契约字段长什么样、运行时怎么消费」的骨架示范。字段迁移后本 seam 退化为
 * 运行时装配层（把 contracts 里的配置读进来执行），Definition / Provider / Consumer
 * 的三件套结构不变。
 *
 * ── 4 个设计点（本 seam 用可运行代码体现）─────────────────────────────────
 * 1) 回退阶段点 rejectToStepKey：每个阶段可声明「打回时回退到哪个阶段」。
 *    演示：test 阶段 rejectToStepKey='develop' —— 测试失败回退到 dev，而不是回退到
 *    code-review（中间审查环节不重跑，直接回到最早可修复的起点）。
 * 2) 产物血缘 based_on 链：dev→code-review→test 三个合并阶段的产物各自独立
 *    （代码 / 审查记录 / 测试报告），用 `basedOn` 串成链；最终反馈 = 链尾
 *    test 的测试报告，但中间产物（如 code-review 的审查记录）可单独查询。
 * 3) prev/post hook：阶段可声明 prevHooks（前置检查）与 postHooks（后置 = 门禁 /
 *    规范），在运行时注册表里以 hook id 寻址、由运行时统一执行（runPostHooks），
 *    是系统级能力，而不是塞进 agent 的 prompt。
 * 4) agent + prompt 可配置：每阶段声明 agent（执行体 provider id，如
 *    'execution:mock'）+ promptRef（提示词引用）+ hooks —— 执行体与提示词都是
 *    可替换的配置项，不进代码。
 *
 * `providerName(): string`：Provider 自报标识（如 'default-stages'），用于日志与
 * 可追溯性。注：不能叫 `name()` —— vendored cordis 的 `Service` 基类已声明并赋值
 * `name: string`（`super(ctx,'stageOrchestration')` 时 `this.name='stageOrchestration'`），
 * 同名方法运行期被自有属性遮蔽、类型期触发 TS2416，故用 `providerName()`（约定与
 * seams/{dev-profile,execution,ai-capability,gate-l3} 一致）。
 */
import { Context, Service } from '@deepseek-ai/cordis'

/**
 * 单个系统级 hook（prev 前置 / post 后置门禁）：按 id 注册到运行时，由运行时
 * 统一调度执行，而非写死在某个 agent 的 prompt 里。
 * run 返回确定性结果：ok = 零违规；violations = 违规明细（hookId: 说明）。
 */
export interface StageHook {
  /** hook 唯一 id（如 'l2:required-artifact-types' / 'lint:no-console' / 'coverage:floor-80'）。 */
  id: string
  /** 执行一次 hook：stageId 命名单个阶段，artifacts 为该阶段当前产物清单。 */
  run(input: { stageId: string; artifacts: string[] }): Promise<{ ok: boolean; violations: string[] }>
}

/**
 * 单个阶段的编排配置（合并配置：agent + prompt + 回退 + hooks + 产物血缘）。
 * 对应真实落地后 contracts stage-config 的形态；本 seam 先以运行时数据落地。
 */
export interface StageOrchestrationConfig {
  /** 阶段 id（编排寻址键，如 'develop' / 'code-review' / 'test'）。 */
  stageId: string
  /**
   * 执行体 provider id（agent 可配置）：如 'execution:mock'，指向 execution seam
   * 的某个 Provider；换执行体 = 换这个 id 对应的 Provider，阶段代码零改动。
   */
  agent: string
  /** 提示词引用（prompt 可配置）：如 'prompt/dev'，指向 prompt 注册表里的条目。 */
  promptRef: string
  /** 回退阶段点：本阶段被打回（post 门禁失败）时回退到的阶段 id；缺省 = 不回退。 */
  rejectToStepKey?: string
  /** 产物血缘上游（based_on 链）：本阶段产物基于哪个上游阶段产物；缺省 = 根阶段。 */
  basedOn?: string
  /** 前置 hook id 列表（prev hooks）：阶段开始前由运行时统一执行。 */
  prevHooks: string[]
  /** 后置 hook id 列表（post hooks = 门禁/规范）：阶段结束后由运行时统一执行（runPostHooks）。 */
  postHooks: string[]
}

/** 类型化 `ctx.stageOrchestration` 访问（TS 声明合并）。 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    stageOrchestration: StageOrchestrationRuntime
  }
}

/** 阶段编排 seam 的实现契约：注册 / 解析 / 列出 / hook 注册与门禁执行 / 回退寻址。 */
export abstract class StageOrchestrationRuntime extends Service {
  constructor(ctx: Context) {
    super(ctx, 'stageOrchestration')
  }

  /** Provider 自报标识（如 'default-stages'），用于日志与可追溯性。 */
  abstract providerName(): string

  /** 注册一个阶段的合并配置；同一 stageId 重复注册由实现方抛错（只严不松，防静默覆盖）。 */
  abstract register(config: StageOrchestrationConfig): void

  /** 按 stageId 解析阶段配置；未知阶段返回 undefined（不抛错，供调用方降级）。 */
  abstract resolve(stageId: string): StageOrchestrationConfig | undefined

  /** 列出当前注册的全部阶段配置（含 agent / promptRef / rejectToStepKey / hooks / basedOn）。 */
  abstract list(): StageOrchestrationConfig[]

  /** 注册一个系统级 hook（prev/post 共用注册表）；id 冲突由实现方抛错。 */
  abstract registerHook(hook: StageHook): void

  /**
   * 后置门禁执行：按 stage.postHooks 的顺序逐个执行并汇总 violations（系统级，
   * 与 agent 无关）。未知 stage 抛错（无法门禁就不能静默放行）；未注册的 hook id
   * 记为违规（只严不松，拒绝静默降严）。
   */
  abstract runPostHooks(stageId: string, artifacts: string[]): Promise<{ ok: boolean; violations: string[] }>

  /** 回退寻址：stageId 的 rejectToStepKey（打回时的回退目标阶段）；未声明/未知阶段返回 undefined。 */
  abstract rejectTarget(stageId: string): string | undefined
}
