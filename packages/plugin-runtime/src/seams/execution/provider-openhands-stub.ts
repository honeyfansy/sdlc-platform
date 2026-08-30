/**
 * OpenHandsExecutionRuntime — 阶段执行体 seam 的第二个 Provider（stub）。
 *
 * 真实 OpenHands 接线放阶段 2（Phase 2）：经 HTTP 调 sidecar / agent-server，
 * 把 `stageId` / `stageContext` 交给 OpenHands agent 执行并收集 artifacts。
 * 此处**只做 stub**：确定性返回成功与占位 artifacts，不引入 @dlc/tool-client
 * 或任何真实网络依赖 —— 仅用于在组合层验证「换一行 name 即换 Provider」。
 */
import { ExecutionRuntime } from './definition.js'

export class OpenHandsExecutionRuntime extends ExecutionRuntime {
  override providerName(): string {
    return 'openhands-stub'
  }

  override async runStage(stage: { stageId: string; stageContext?: unknown }): Promise<{ ok: boolean; provider: string; artifacts?: string[] }> {
    return {
      ok: true,
      provider: 'openhands-stub',
      artifacts: [`openhands-${stage.stageId}.md`],
    }
  }
}

export default OpenHandsExecutionRuntime
