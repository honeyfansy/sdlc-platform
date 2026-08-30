/**
 * OpenHandsExecutionRuntime — 阶段执行体 seam 的真实 Provider（经 sidecar → OpenHands）。
 *
 * 这是「真实切换」的第一刀：把现有真实执行体（@dlc/tool-client 的 SidecarHttpClient，
 * HTTP 调 sidecar → OpenHands Agent Server）接成 ExecutionRuntime 的 Provider。
 * baseUrl 缺省读 env DLC_SIDECAR_BASE（与 @dlc/api 组合根同源）。
 *
 * 换 Provider = patch 里把 execution-provider 的 name 从 provider-mock.ts
 * 换成本文件 —— Consumer / Definition / 编排层零改动。
 */
import type { StageConfig, StageContext, StageResult } from '@dlc/contracts'
import type { ToolHealth } from '@dlc/contracts-internal'
import { SidecarHttpClient } from '@dlc/tool-client'
import { ExecutionRuntime } from './definition.js'

export class OpenHandsExecutionRuntime extends ExecutionRuntime {
  private readonly client: SidecarHttpClient

  constructor(ctx: import('@deepseek-ai/cordis').Context) {
    super(ctx)
    this.client = new SidecarHttpClient()
  }

  override providerName(): string {
    return 'openhands'
  }

  override executeStage(stage: StageContext, config: StageConfig): Promise<StageResult> {
    return this.client.executeStage(stage, config)
  }

  override health(): Promise<ToolHealth> {
    return this.client.health()
  }
}

export default OpenHandsExecutionRuntime
