/**
 * flow-engine-provider — 编排层装配插件（最后一刀：用 Cordis ctx 装配 FlowEngine）。
 *
 * 这是「运行时插件装配替代编译期硬编码」的关键一跳：
 *   - 4 个已 seam 化的能力（execution / telemetry / artifactStorage / gateL3）从 ctx 获取，
 *     契约已对齐 contracts-internal 接缝，直接作为 ToolExecutor / Observability /
 *     ArtifactStore / L3Evaluator 注入 FlowEngine；
 *   - 编排层核心（configService 的仓库 + 门禁链 + 人工把关）仍硬编码创建
 *     （它们不是可替换能力，是编排语义，见 ADR 的「核心 vs 可插拔」判据）。
 *
 * 效果：换执行体/观测/存储/门禁 = 换 patch 里对应 seam 的 Provider 行；
 * FlowEngine 装配逻辑本身不再感知具体实现。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'
import type { ArtifactStore, Observability, ToolExecutor } from '@dlc/contracts-internal'
import { DEFAULT_TEMPLATE, FlowEngineImpl } from '@dlc/orc-flow'
import { ConfigServiceImpl, InMemoryTemplateRepository } from '@dlc/orc-config'
import { GateChainImpl } from '@dlc/orc-gate'
import { HITLOrchestratorImpl } from '@dlc/orc-human'
import type { L3Evaluator } from '@dlc/orc-gate'

declare module '@deepseek-ai/cordis' {
  interface Context {
    flowEngine: FlowEngineImpl
  }
}

export const flowEngineProvider: Plugin.Object = {
  name: 'flow-engine-provider',
  inject: ['execution', 'telemetry', 'artifactStorage', 'gateL3'],
  async apply(ctx: Context) {
    // 4 个 seam 契约已对齐接缝，直接注入（类型断言兜底 Service 子类的额外成员）。
    const toolExecutor = ctx.execution as unknown as ToolExecutor
    const observability = ctx.telemetry as unknown as Observability
    const artifactStore = ctx.artifactStorage as unknown as ArtifactStore
    const l3Evaluator = ctx.gateL3 as unknown as L3Evaluator

    // 编排层核心（不 seam 化）：配置服务（InMemory 仓库 + bootstrap 默认模板）。
    const repository = new InMemoryTemplateRepository()
    await repository.save(DEFAULT_TEMPLATE)
    const configService = new ConfigServiceImpl({ repository })

    // 门禁链（L3 评估器来自 ctx.gateL3）+ 人工把关。
    const gateChain = new GateChainImpl({ artifactStore, observability, l3Evaluator })
    const hitlOrchestrator = new HITLOrchestratorImpl({ artifactStore, observability })

    const flowEngine = new FlowEngineImpl({
      gateChain,
      hitlOrchestrator,
      artifactStore,
      configService,
      toolExecutor,
      observability,
    })
    ctx.provide('flowEngine', flowEngine)
  },
}

export default flowEngineProvider
