/**
 * AiCapability — 第二层 AI 能力总线（AI Integration Bus）的 Definition。
 *
 * seam 三件套之一：Definition 只声明 `ctx.aiCapabilities` 的接口契约，不携带任何实现。
 * Provider（实现类）加载即注册 `ctx.aiCapabilities`；Consumer 通过
 * `inject: ['aiCapabilities']` 依赖就绪后使用。替换 Provider 即可整体替换能力注册表，
 * 无需改动 Definition 与 Consumer。
 *
 * 对应 SDLC Level 2 图 AI Integration Layer 的能力集（5 个示例能力）：
 *   artifact-generation     产物生成（Development/Testing）
 *   contradiction-detection 矛盾检测（Requirements）
 *   precheck-review         预检查审查（Development — 风格/安全/逻辑预检）
 *   pipeline-diagnostics    流水线诊断（CI/CD）
 *   adr-autofill            ADR 自动填充（Documentation）
 *
 * 形态对齐 `seam-example/execution.ts`：`export abstract class Xxx extends Service {
 * constructor(ctx){ super(ctx,'<key>') } ... }` —— `super(ctx, 'aiCapabilities')`
 * 即把本实例注册为 `ctx.aiCapabilities`，fiber 卸载时自动撤销。
 */
import { Context, Service } from '@deepseek-ai/cordis'

/** 一次 AI 能力调用的输入：stageId 命名单个 SDLC 阶段，context 为该阶段上下文载荷。 */
export interface AiCapabilityInput {
  stageId: string
  context?: unknown
}

/** 一次 AI 能力调用的确定性结果。 */
export interface AiCapabilityOutput {
  ok: boolean
  summary: string
}

/** 单个 AI 能力：能力总线上按 id 寻址的一个 slot。 */
export interface AiCapability {
  id: string
  run(input: AiCapabilityInput): Promise<AiCapabilityOutput>
}

/** 类型化 `ctx.aiCapabilities` 访问（TS 声明合并）。 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    aiCapabilities: AiCapabilityRegistry
  }
}

/** AI 能力总线 seam 的实现契约：注册能力 + 按 id 调度执行。 */
export abstract class AiCapabilityRegistry extends Service {
  constructor(ctx: Context) {
    super(ctx, 'aiCapabilities')
  }

  /**
   * Provider 自报标识（如 'default-registry'），用于日志与可追溯性。
   * 与 src/seams/{execution,gate-l3} 同约定：规格里的 Provider name 以
   * 实例方法形式暴露（不能叫 `name()` —— 与 `Service.name: string`
   * 属性冲突，见 seams/execution/definition.ts 文件头注释）。
   */
  abstract providerName(): string

  /** 注册一个能力；id 冲突时实现方可选择抛错或覆盖。 */
  abstract register(cap: AiCapability): void

  /** 按 id 执行能力；未知 id 由实现方抛错。 */
  abstract run(id: string, input: AiCapabilityInput): Promise<AiCapabilityOutput>
}
