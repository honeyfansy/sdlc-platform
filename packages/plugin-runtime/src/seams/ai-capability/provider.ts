/**
 * DefaultAiCapabilityRegistry — AI 能力总线 seam 三件套之二：Provider（实现类）。
 *
 * 内存 Map 注册表：加载即注册 `ctx.aiCapabilities`，并在构造时预置 Level 2 图
 * AI Integration Layer 的 5 个示例能力（每个返回确定性结果，便于验证 seam 闭环）。
 *
 * Provider name = 'default-registry'（经 `providerName()` 自报，与
 * seams/{execution,gate-l3} 同约定）：作为 Service 子类插件加载（loader entry 的
 * name 指向本文件），fiber 卸载时自动撤销注册。
 *
 * 5 个能力后续如何各自独立 Provider 化：见文件末尾的演进注释。
 */
import { Context } from '@deepseek-ai/cordis'
import {
  AiCapabilityRegistry,
  type AiCapability,
  type AiCapabilityInput,
  type AiCapabilityOutput,
} from './definition.js'

/** 预置 5 个示例能力：确定性输出，id 即能力总线上可寻址的 slot 名。 */
const presetCapabilities: AiCapability[] = [
  {
    id: 'artifact-generation',
    run: async (input: AiCapabilityInput): Promise<AiCapabilityOutput> => ({
      ok: true,
      summary: `artifact generated for stage '${input.stageId}'`,
    }),
  },
  {
    id: 'contradiction-detection',
    run: async (): Promise<AiCapabilityOutput> => ({
      ok: true,
      summary: 'no contradictions found',
    }),
  },
  {
    id: 'precheck-review',
    run: async (): Promise<AiCapabilityOutput> => ({
      ok: true,
      summary: 'precheck review passed',
    }),
  },
  {
    id: 'pipeline-diagnostics',
    run: async (): Promise<AiCapabilityOutput> => ({
      ok: true,
      summary: 'pipeline healthy',
    }),
  },
  {
    id: 'adr-autofill',
    run: async (input: AiCapabilityInput): Promise<AiCapabilityOutput> => ({
      ok: true,
      summary: `adr autofilled for stage '${input.stageId}'`,
    }),
  },
]

export class DefaultAiCapabilityRegistry extends AiCapabilityRegistry {
  private readonly capabilities = new Map<string, AiCapability>()

  constructor(ctx: Context) {
    super(ctx)
    for (const cap of presetCapabilities) {
      this.register(cap)
    }
  }

  /** Provider 自报标识：default-registry（与 seams/{execution,gate-l3} 的 providerName 约定一致）。 */
  override providerName(): string {
    return 'default-registry'
  }

  override register(cap: AiCapability): void {
    if (this.capabilities.has(cap.id)) {
      throw new Error(`ai capability already registered: ${cap.id}`)
    }
    this.capabilities.set(cap.id, cap)
  }

  override async run(id: string, input: AiCapabilityInput): Promise<AiCapabilityOutput> {
    const cap = this.capabilities.get(id)
    if (cap === undefined) {
      throw new Error(
        `ai capability not found: ${id} (registered: ${[...this.capabilities.keys()].join(', ') || 'none'})`,
      )
    }
    return cap.run(input)
  }
}

export default DefaultAiCapabilityRegistry

/**
 * ── 后续演进：5 个 AI 能力如何各自独立 Provider 化 ─────────────────────────
 * 当前 DefaultAiCapabilityRegistry 把 5 个示例能力内联注册（单一 Provider，
 * providerName = 'default-registry'）。若每个能力要独立实现/独立演进节奏，按
 * seam 的替换语义拆开即可，Definition/Consumer/内核零改动：
 *
 * 1) 每个能力做成一个「能力 Provider」插件（如 providers/contradiction-detection.ts），
 *    实现 AiCapability 接口并在 apply()/构造里调用 ctx.aiCapabilities.register(cap)
 *    自注册；该模块路径作为 loader entry 行名写进 patch —— 组合层只改行，内核不动。
 * 2) 需要一个轻量「注册入口」约定：谁加载谁注册，或按 entry config 白名单过滤，
 *    避免多个 Provider 对同一 id 重复 register（当前 register 对重复 id 直接抛错）。
 * 3) Consumer 的 run(id, input) 调用不变；能力从「一个注册表内联」平滑演进为
 *    「多个 Provider 各自注册」，这正是把注册表本身做成 seam 的收益。
 */
