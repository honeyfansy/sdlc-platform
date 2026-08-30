/**
 * MockExecutionRuntime — 阶段执行体 seam 的 Provider（确定性 mock）。
 *
 * 作为插件加载（loader entry `name: '../src/seams/execution/provider-mock.ts'`）：
 * cordis 识别 Service 子类，`super(ctx, 'execution')` 在 fiber 激活时注册
 * `ctx.execution`，fiber 卸载时自动撤销。
 *
 * 契约对齐 ToolExecutor：executeStage 返回确定性 SUCCESS（空产物）、health 返回
 * 确定性 ToolHealth。换 Provider = patch 里把 name 换成 provider-openhands.ts。
 */
import type { StageConfig, StageContext, StageResult } from '@dlc/contracts'
import type { ToolHealth } from '@dlc/contracts-internal'
import { ExecutionRuntime } from './definition.js'

export class MockExecutionRuntime extends ExecutionRuntime {
  override providerName(): string {
    return 'mock'
  }

  override async executeStage(_stage: StageContext, _config: StageConfig): Promise<StageResult> {
    return {
      status: 'SUCCESS',
      artifacts: [],
      metrics: { tokens: 0, durationMs: 0, retries: 0 },
    }
  }

  override async health(): Promise<ToolHealth> {
    return { ok: true, modelTemplate: 'mock' }
  }
}

export default MockExecutionRuntime
