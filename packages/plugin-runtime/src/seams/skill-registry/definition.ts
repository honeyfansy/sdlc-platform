/**
 * SkillRegistry — skill 实体 + 组合 seam 的 Definition（抽象 Service 子类）。
 *
 * seam 三件套之一：Definition 只声明 `ctx.skills` 的接口契约，不携带任何实现。
 * Provider（实现类，见 provider.ts）加载即注册 `ctx.skills`；Consumer（consumer.ts）
 * 通过 `inject: ['skills']` 依赖就绪后使用。替换 Provider = patch 里换一行 name，
 * Definition 与 Consumer 零改动。
 *
 * ── 回答「一个需求既有前端又有后台，开发 agent 怎么要求」─────────────────────
 * 标准答案：**组合多个 skill**（前端 skill + 后台 skill 并存），而不是定制一个
 * 「前端+后台全栈 skill」。定制合并会组合爆炸：N 个独立维度 → 2^N 种定制组合，
 * 每新增一个维度都要新增一批合并 skill，不可维护；组合则是「按需声明 + 拼装」，
 * N 个维度最多 N 个基础 skill。
 *
 * skill = 可插拔能力包：agent（执行体）+ 规范（lintRules）+ 单测框架 + 工具列表 +
 * 产物类型。一个需求按维度（frontend / backend / ...）声明，开发 agent 经
 * `ctx.skills.resolve(['frontend','backend'])` 取回一组 skill（组合），逐个挂载
 * 能力，而不是从 prompt 里猜「要用什么规范、能调什么工具、产出什么」。
 *
 * 对应业界做法：OpenHands 多 skill 并存（agent 按任务选择组合）、ChatDev
 * skills.allow 列表（白名单声明可用 skill）、Dify 工具列表（按场景勾选工具）——
 * 都是「可插拔能力包的组合」，不是定制合并。
 *
 * `providerName(): string`：Provider 自报标识（如 'default-skills'），用于日志与
 * 可追溯性。注：不能叫 `name()` —— vendored cordis 的 `Service` 基类已声明并赋值
 * `name: string`（`super(ctx,'skills')` 时 `this.name='skills'`），同名方法
 * 运行期被自有属性遮蔽、类型期触发 TS2416，故用 `providerName()`（约定与
 * seams/{dev-profile,stage-orchestration,execution,ai-capability,gate-l3} 一致）。
 */
import { Context, Service } from '@deepseek-ai/cordis'

/** 一个 skill：可插拔能力包（agent + 规范 + 工具 + 产物类型）。 */
export interface Skill {
  /** skill 唯一 id（如 'frontend-web' / 'backend-api'）。 */
  id: string
  /** 人类可读名。 */
  name: string
  /**
   * 能力维度（组合的寻址键）：需求按维度声明，每个维度命中一个 skill。
   * 'fullstack' 是反例标注（定制合并的 skill），不推荐使用。
   */
  dimensions: ('frontend' | 'backend' | 'fullstack' | string)[]
  /** 目标语言（如 'typescript'）；skill 不绑定语言时可缺省。 */
  language?: string
  /** 执行体 provider id（如 'execution:mock'，指向 execution seam 的某个 Provider）。 */
  agent: string
  /** 确定性规范规则 id 集合（如 no-console / no-todo），接 dev-profile 的 lint 门禁。 */
  lintRules: string[]
  /** 单测框架名（如 vitest / junit5），用于驱动单测执行；skill 不绑单测时可缺省。 */
  testFramework?: string
  /** 该 skill 允许调用的工具（如 file_editor / terminal）。 */
  tools: string[]
  /** 该 skill 可产出的产物类型（如 code / test-report / adr）。 */
  artifactTypes: string[]
}

/** 类型化 `ctx.skills` 访问（TS 声明合并）。 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    skills: SkillRegistry
  }
}

/** SkillRegistry seam 的实现契约：注册 / 解析（组合） / 列出。 */
export abstract class SkillRegistry extends Service {
  constructor(ctx: Context) {
    super(ctx, 'skills')
  }

  /** Provider 自报标识（如 'default-skills'），用于日志与可追溯性。 */
  abstract providerName(): string

  /** 注册一个 skill；同一 id 重复注册由实现方抛错（只严不松，防静默覆盖）。 */
  abstract register(skill: Skill): void

  /**
   * 按维度组合解析：把输入维度展开成「每个维度对应的 skill 列表」（按输入维度
   * 顺序、按 skill id 去重）。例如 resolve(['frontend','backend']) 返回
   * [frontend-web, backend-api] 两个 skill（组合）——一个需求挂多个 skill，
   * 不定制全栈 skill。未知维度被忽略（不抛错，供调用方降级）。
   */
  abstract resolve(dimensions: string[]): Skill[]

  /** 列出当前注册的全部 skill（含维度 / agent / 规范 / 工具 / 产物类型）。 */
  abstract list(): Skill[]
}
