/**
 * SkillRegistry — skill 实体 + 组合 seam 的 Definition（抽象 Service 子类）。
 *
 * seam 三件套之一：Definition 只声明 `ctx.skills` 的接口契约，不携带任何实现。
 * Provider（实现类，见 provider.ts）加载即注册 `ctx.skills`；Consumer（consumer.ts）
 * 通过 `inject: ['skills']` 依赖就绪后使用。替换 Provider = patch 里换一行 name，
 * Definition 与 Consumer 零改动。
 *
 * ── G-10a：StageHandler 按 skill 路由（stage → skill → handler 分派）─────────
 * 注册表预置 SK-01~SK-07 真实 skill 实体（对应 WBS/CLAUDE.md 的 7 个子 Skill），
 * 每个 skill 映射一个 SDLC 阶段（`stage` 字段）：SK-01 requirements-skill
 * （stage='requirement'）→ SK-02 architecture-skill（'architecture'）→ SK-03 development-skill
 * （'develop'）→ SK-04 testing-skill（'test'）→ SK-05 documentation-skill（'document'）；
 * SK-06 orchestration-skill / SK-07 monitoring-skill 是跨阶段层 skill（stage='*'，
 * 不绑定单一阶段，随行每个 stage 的编排与监控）。
 *
 * 路由语义：StageHandler 拿到一个 stageId 后，经 `ctx.skills.resolveByStage(stageId)`
 * 取回「该 stage 对应的 skill」——stage 专属 skill（exact 命中）+ 跨阶段层 skill
 * （stage='*' 的编排/监控随行），再按 skill.agent 找到执行体、按 lintRules /
 * testFramework / coverageFloor 挂门禁、按 artifactTypes 校验产物。
 *
 * 边界声明：**本 seam 只提供 skill 注册表真实化（注册 + 解析 + 列出）**。
 * orc-flow / worker 侧的真正路由接线（消费 StageConfig.agent + 分派执行、执行
 * skill 定义的 lint/测试/产物门禁）属 G-10 后续，不在本 seam。
 *
 * ── 保留的「组合」语义（与按 stage 路由并存）────────────────────────────────
 * skill = 可插拔能力包：agent（执行体）+ 规范（lintRules）+ 单测框架 + 工具列表 +
 * 产物类型。一个需求可按能力维度（如 ['development','testing']）经
 * `ctx.skills.resolve(dimensions)` 取回一组 skill（组合），逐个挂载能力。
 * 两条寻址路径并存：维度组合面向「一个需求挂多个能力包」，stage 路由面向
 * 「阶段派发执行体」。
 *
 * `providerName(): string`：Provider 自报标识（如 'default-skills'），用于日志与
 * 可追溯性。注：不能叫 `name()` —— vendored cordis 的 `Service` 基类已声明并赋值
 * `name: string`（`super(ctx,'skills')` 时 `this.name='skills'`），同名方法
 * 运行期被自有属性遮蔽、类型期触发 TS2416，故用 `providerName()`（约定与
 * seams/{dev-profile,stage-orchestration,execution,ai-capability,gate-l3} 一致）。
 */
import { Context, Service } from '@deepseek-ai/cordis'

/** 一个 skill：可插拔能力包（agent + 规范 + 工具 + 产物类型），可映射一个 SDLC 阶段。 */
export interface Skill {
  /** skill 唯一 id（如 'development-skill'）。 */
  id: string
  /** 人类可读名（含 SK 编号，如 'SK-03 Development Skill'）。 */
  name: string
  /**
   * 能力维度（组合的寻址键）：需求按维度声明，每个维度命中一个 skill。
   * 维度组合解析 resolve(dimensions) 与按阶段解析 resolveByStage(stageId) 并存。
   */
  dimensions: string[]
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
  /** 该 skill 可产出的产物类型（如 code / doc / test-result）。 */
  artifactTypes: string[]
  /**
   * 映射的 SDLC 阶段 id（StageHandler 按 skill 路由的寻址键）：
   * 'requirement' / 'architecture' / 'develop' / 'test' / 'document' 五阶段各一个 stage 专属 skill；
   * '*' = 跨阶段层 skill（SK-06 编排 / SK-07 监控，随行每个 stage）。
   * 不映射阶段的 skill 可缺省（此时只能经 resolve(dimensions) 寻址）。
   */
  stage?: string
  /** 提示词引用（如 'prompt/req'），指向 prompt 注册表里的条目（对应 StageConfig.promptRef）。 */
  promptRef?: string
  /** 覆盖率门禁下限（0-100，如 SK-04 的 80）：测试类 skill 驱动 L2 覆盖率 gate。 */
  coverageFloor?: number
}

/** 类型化 `ctx.skills` 访问（TS 声明合并）。 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    skills: SkillRegistry
  }
}

/** SkillRegistry seam 的实现契约：注册 / 解析（组合 + 按 stage） / 列出。 */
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
   * 顺序、按 skill id 去重）。例如 resolve(['development','testing']) 返回
   * [development-skill, testing-skill]（组合）——一个需求挂多个能力包。未知维度
   * 被忽略（不抛错，供调用方降级）。
   */
  abstract resolve(dimensions: string[]): Skill[]

  /**
   * 按 SDLC 阶段解析（StageHandler 路由入口）：返回「该 stage 对应的 skill」——
   * 先按 stage 精确命中（如 'develop' → development-skill），再追加 stage='*' 的跨阶段
   * 层 skill（SK-06 编排 / SK-07 监控，随行每个 stage）。未知阶段只返回跨阶段层
   * skill（或空列表），不抛错，供调用方降级。
   */
  abstract resolveByStage(stageId: string): Skill[]

  /** 列出当前注册的全部 skill（含 stage / agent / lintRules / tools / artifactTypes）。 */
  abstract list(): Skill[]
}
