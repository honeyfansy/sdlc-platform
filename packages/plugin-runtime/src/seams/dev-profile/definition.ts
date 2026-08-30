/**
 * DevProfileRegistry — 开发 profile seam 的 Definition（抽象 Service 子类）。
 *
 * seam 三件套之一：Definition 只声明 `ctx.devProfiles` 的接口契约，不携带任何实现。
 * Provider（实现类，见 provider.ts）加载即注册 `ctx.devProfiles`；Consumer（consumer.ts）
 * 通过 `inject: ['devProfiles']` 依赖就绪后使用。替换 Provider = patch 里换一行 name，
 * Definition 与 Consumer 零改动。
 *
 * ── 回答「不同需求用不同语言/规范/单测，如何系统化落地而不全靠 AI agent」──
 * 核心主张：语言 + 代码规范 + 单测框架 + 覆盖率下限不是 prompt 里的自然语言描述，
 * 而是**可插拔、可声明、可门禁**的配置对象（DevProfile）。AI agent（或任何调用方）
 * 不再从 prompt 里"猜"要用什么规范，而是通过 `ctx.devProfiles.resolve(language)`
 * 取到一份确定性 profile，再经 `checkLint(language, source)` 拿到**确定性违规列表**。
 *
 * 三层语义：
 *   1) 声明（可插拔）：DevProfile 是纯数据——language 决定目标运行时，
 *      lintRules 是确定性规则 id 集合，testFramework 驱动单测执行，coverageFloor 是覆盖率下限；
 *   2) 解析（可寻址）：resolve(language) 按语言取 profile，语言即寻址键；
 *   3) 门禁（可验证）：checkLint(language, source) 按该语言的 lintRules 对源码做确定性
 *      检查（no-console 命中 console.log、no-todo 命中 TODO 即违规……）——这是
 *      L2 确定性规范门禁的示范，真实落地可换成 eslint / golangci-lint / pylint 等
 *      外部工具（见 provider.ts 末尾的落地路径注释）。
 *
 * `providerName(): string`：Provider 自报标识（如 'default-profiles'），用于日志与
 * 可追溯性。注：不能叫 `name()` —— vendored cordis 的 `Service` 基类已声明并赋值
 * `name: string`（`super(ctx,'devProfiles')` 时 `this.name='devProfiles'`），同名方法
 * 运行期被自有属性遮蔽、类型期触发 TS2416，故用 `providerName()`（约定与
 * seams/{execution,ai-capability,gate-l3} 一致）。
 */
import { Context, Service } from '@deepseek-ai/cordis'

/** 一个开发 profile：语言 + 规范 + 单测 + 覆盖率下限的声明式配置。 */
export interface DevProfile {
  /** profile 唯一 id（如 'ts-default' / 'java-default'），与 language 解耦，允许多 profile 共享语言。 */
  id: string
  /** 目标语言（registry 寻址键，解析时大小写不敏感）。 */
  language: string
  /** 确定性规范规则 id 集合（如 no-console / naming-convention / no-unused）。 */
  lintRules: string[]
  /** 单测框架名（如 vitest / junit5 / pytest），用于驱动单测执行。 */
  testFramework: string
  /** 覆盖率下限（百分比 0-100），接 L2 覆盖率门禁（coverage-gate）。 */
  coverageFloor: number
}

/** 确定性规范门禁结果：ok = 零违规；violations 为违规明细（ruleId: 说明）。 */
export interface LintResult {
  ok: boolean
  violations: string[]
}

/** 类型化 `ctx.devProfiles` 访问（TS 声明合并）。 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    devProfiles: DevProfileRegistry
  }
}

/** DevProfileRegistry seam 的实现契约：注册 / 解析 / 列出 / 确定性规范门禁。 */
export abstract class DevProfileRegistry extends Service {
  constructor(ctx: Context) {
    super(ctx, 'devProfiles')
  }

  /** Provider 自报标识（如 'default-profiles' / 'eslint-backed'），用于日志与可追溯性。 */
  abstract providerName(): string

  /** 注册一个 profile；同一 language 重复注册由实现方抛错（只严不松，防静默覆盖）。 */
  abstract register(profile: DevProfile): void

  /** 按语言解析 profile；未知语言返回 undefined（不抛错，供调用方降级）。 */
  abstract resolve(language: string): DevProfile | undefined

  /** 列出当前注册的全部 profile（含各语言的规范/单测/覆盖率配置）。 */
  abstract list(): DevProfile[]

  /**
   * 确定性规范门禁：按 language 对应 profile 的 lintRules 对 source 逐条检查。
   * 未知语言抛错（无法门禁就不能静默放行）；规则按 L2「只严不松」语义——
   * 未实现的规则 id 记为违规而非忽略（见 provider.ts）。
   */
  abstract checkLint(language: string, source: string): LintResult
}
