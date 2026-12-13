/**
 * client.ts —— Temporal Client 启动（防双跑：REJECT_DUPLICATE + workflowId={namespace}:{projectId}）。
 *
 * 职责（ADR-001 / FlowEngine.start 语义对齐）：
 *  - startPipeline(client, projectId, templateInput, opts?) → `client.workflow.start(sdlcPipelineWorkflow,
 *    { workflowId, workflowIdReusePolicy: REJECT_DUPLICATE, taskQueue, args: [{ projectId, snapshot }] })`；
 *  - 二次 start 捕获 `WorkflowExecutionAlreadyStartedError`（REJECT_DUPLICATE 语义）→ 返回原 handle
 *    （`alreadyRunning: true`，不新建执行 —— 与 FlowEngineImpl.start 的防双跑行为一致）。
 */
import { Client, WorkflowExecutionAlreadyStartedError, WorkflowIdReusePolicy } from '@temporalio/client';
import type { WorkflowHandle } from '@temporalio/client';
import type { StageConfig, StageNode } from '@dlc/contracts';
import type { ProjectTemplateSnapshot } from '@dlc/contracts-internal';
import {
  sdlcPipelineWorkflow,
  type PipelineWorkflowInput,
  type ReworkLimitsByStage,
} from './workflows.js';

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

/** startPipeline 的模板输入（可扩展 stageConfigs；缺省节点无配置 → workflow 内兜底默认配置）。 */
export interface PipelineTemplateInput {
  id: string;
  version: string;
  nodes: StageNode[];
  stageConfigs?: Record<string, StageConfig>;
  /** 段 A：Agent Profile 决议快照（stageId → {profileId,agentId,modelId}），组合根在 start 前解析展开。 */
  agentProfiles?: PipelineWorkflowInput['agentProfiles'];
}

export interface StartPipelineOptions {
  /** workflow 所在 taskQueue（worker 注册的 taskQueue，必须一致）。 */
  taskQueue: string;
  /** workflowId 命名空间前缀（默认 'dlc'）：workflowId = `${namespace}:${projectId}`。 */
  namespace?: string;
  /** 复用策略（默认 REJECT_DUPLICATE —— 防双跑硬约束）。 */
  workflowIdReusePolicy?: WorkflowIdReusePolicy;
  /** 门控调度（阶段 2）：manual 阶段不自动 advance，等 transitionStage Signal（默认 false 全自动）。 */
  gateManualStages?: boolean;
  /** 小循环自动回流（#2）：失败可重试 + rejectToStepKey → 自动回退重跑（默认 false）。 */
  autoRework?: boolean;
  /** 单阶段回退次数上限（防死循环）；默认 3。 */
  maxRollbacks?: number;
  /** CR 打回次数上限（E1，独立于 maxRollbacks）；默认 3。 */
  maxCrRejects?: number;
  /** 打回次数按阶段（模板）可配置（E2）：stageId → {maxRollbacks?, maxCrRejects?} 纯数据映射。 */
  reworkLimits?: ReworkLimitsByStage;
  /** 预算熔断（ADR-015 P1）：整条 pipeline 的 token 上限；缺省由引擎按 env 兜底，仍无则不限。 */
  tokenBudget?: number;
  /** 接管上限（ADR-016 D6）：同 attempt 内最多换几代执行体，缺省 1；0 = 关闭接管。 */
  maxTakeovers?: number;
}

export interface StartPipelineResult {
  handle: WorkflowHandle<typeof sdlcPipelineWorkflow>;
  workflowId: string;
  /** true = 二次 start 被 REJECT_DUPLICATE 拒绝，返回原 handle（防双跑）。 */
  alreadyRunning: boolean;
}

// ---------------------------------------------------------------------------
// 实现
// ---------------------------------------------------------------------------

const DEFAULT_NAMESPACE = 'dlc';

/** 由模板输入构建 workflow 入参快照（ProjectTemplateSnapshot，纯数据）。 */
export function toSnapshot(
  projectId: string,
  template: PipelineTemplateInput,
): ProjectTemplateSnapshot {
  return {
    projectId,
    templateRef: { id: template.id, version: template.version },
    nodes: template.nodes,
    stageConfigs: template.stageConfigs ?? {},
  };
}

/**
 * 启动 workflow（幂等防双跑）：
 *  - 首次 start → 返回新 handle（alreadyRunning=false）；
 *  - 二次 start → `WorkflowExecutionAlreadyStartedError` → 返回原 handle（alreadyRunning=true）。
 */
export async function startPipeline(
  client: Client,
  projectId: string,
  template: PipelineTemplateInput,
  options: StartPipelineOptions,
): Promise<StartPipelineResult> {
  const namespace = options.namespace ?? DEFAULT_NAMESPACE;
  const workflowId = `${namespace}:${projectId}`;
  const args: [PipelineWorkflowInput] = [
    {
      projectId,
      snapshot: toSnapshot(projectId, template),
      ...(options.gateManualStages !== undefined ? { gateManualStages: options.gateManualStages } : {}),
      ...(options.autoRework !== undefined ? { autoRework: options.autoRework } : {}),
      ...(options.maxRollbacks !== undefined ? { maxRollbacks: options.maxRollbacks } : {}),
      ...(options.maxCrRejects !== undefined ? { maxCrRejects: options.maxCrRejects } : {}),
      ...(options.reworkLimits !== undefined ? { reworkLimits: options.reworkLimits } : {}),
      ...(options.tokenBudget !== undefined ? { tokenBudget: options.tokenBudget } : {}),
      ...(options.maxTakeovers !== undefined ? { maxTakeovers: options.maxTakeovers } : {}),
      ...(template.agentProfiles !== undefined ? { agentProfiles: template.agentProfiles } : {}),
    },
  ];
  try {
    const handle = await client.workflow.start(sdlcPipelineWorkflow, {
      workflowId,
      taskQueue: options.taskQueue,
      workflowIdReusePolicy:
        options.workflowIdReusePolicy ?? WorkflowIdReusePolicy.REJECT_DUPLICATE,
      args,
    });
    return { handle, workflowId, alreadyRunning: false };
  } catch (err) {
    if (err instanceof WorkflowExecutionAlreadyStartedError) {
      // 防双跑：不新建执行，返回原 handle（REJECT_DUPLICATE 语义）。
      const handle = client.workflow.getHandle<typeof sdlcPipelineWorkflow>(workflowId);
      return { handle, workflowId, alreadyRunning: true };
    }
    throw err;
  }
}

export { WorkflowExecutionAlreadyStartedError, WorkflowIdReusePolicy };
