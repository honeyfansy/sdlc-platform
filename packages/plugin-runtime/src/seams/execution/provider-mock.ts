/**
 * MockExecutionRuntime — 阶段执行体 seam 的 Provider（确定性 mock）。
 *
 * 作为插件加载（loader entry `name: '../src/seams/execution/provider-mock.ts'`）：
 * cordis 识别 Service 子类，`super(ctx, 'execution')` 在 fiber 激活时注册
 * `ctx.execution`，fiber 卸载时自动撤销 —— 「加载即注册、卸载即撤销」的可逆副作用。
 *
 * 返回确定性结果（与 stageId 无关），便于验证 seam 闭环与 dump-config/boot 的
 * 离线一致性。换 Provider = patch 里把 name 换成 provider-openhands-stub.ts。
 */
import { ExecutionRuntime } from './definition.js'

export class MockExecutionRuntime extends ExecutionRuntime {
  override providerName(): string {
    return 'mock'
  }

  override async runStage(_stage: { stageId: string; stageContext?: unknown }): Promise<{ ok: boolean; provider: string; artifacts?: string[] }> {
    return {
      ok: true,
      provider: 'mock',
      artifacts: ['mock.md'],
    }
  }
}

export default MockExecutionRuntime
