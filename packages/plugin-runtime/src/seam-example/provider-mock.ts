/**
 * MockExecutionRuntime — seam 三件套之二：Provider（实现类）。
 *
 * 作为插件加载（loader entry `name: '@dlc/plugin-runtime/seam-example/provider-mock'`）：
 * cordis 识别 Service 子类，`super(ctx, 'execution')` 在 fiber 激活时注册 `ctx.execution`，
 * fiber 卸载时自动撤销 —— 这就是「加载即注册、卸载即撤销」的可逆副作用。
 *
 * 返回确定性结果，便于验证 seam 闭环（Consumer 能拿到与实现无关的稳定输出）。
 */
import { ExecutionRuntime } from './execution.js'

export class MockExecutionRuntime extends ExecutionRuntime {
  override async runStage(ctx: unknown): Promise<unknown> {
    return {
      ok: true,
      provider: 'mock',
      deterministic: 'mock-result',
      received: ctx,
    }
  }
}

export default MockExecutionRuntime
