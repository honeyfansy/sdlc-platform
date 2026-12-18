/**
 * temporal-flow-engine.ts —— TemporalFlowEngine：FlowEngine 接口的真实 Temporal 实现。
 *
 * 定位（#3 Temporal 统一）：api 组合根支持「Temporal 模式」—— 用真实 Temporal client 启
 * workflow（@dlc/worker 的 sdlcPipelineWorkflow），替代 orc-flow 的内存引擎（FlowEngineImpl）。
 * 断点续跑 = Temporal durable execution（workflow 状态在 history 快照，崩溃/重启自动从最后
 * event 继续）；防双跑 = REJECT_DUPLICATE（workflowId={namespace}:{projectId}）。
 *
 * 接口映射（对齐 FlowEngine / FlowEngineImpl 语义）：
 *  - start(req)            → client.workflow.start（复用 client.ts startPipeline + REJECT_DUPLICATE
 *                            → alreadyRunning=true 语义一致）；
 *  - retryStage(signal)    → workflow Signal `retryStage`（异步）；
 *  - submitDecision(input) → workflow Signal `submitDecision`（异步；Temporal Signal 不等待
 *                            workflow handler 落态，区别于 FlowEngineImpl 的同步语义）；
 *  - transitionStage(input)→ workflow Signal `transitionStage`（门控调度阶段 2）；
 *  - applyPause(cmd)       → Signal `pauseStage` / `resumeStage`（按 action 分发）；
 *  - getPipeline / isRunning / getStageConfigs → Query（getPipeline / isRunning / getStageConfigs）；
 *    isRunning 对未启动项目返回 false（对齐 FlowEngineImpl，而非抛 WorkflowNotFoundError）；
 *  - listRunningWorkflows() → Temporal ListWorkflowExecutions（WorkflowType + ExecutionStatus=Running）。
 *
 * 错误映射：Temporal 的 WorkflowNotFoundError（@temporalio/common，name='WorkflowNotFoundError'）
 * 直接上抛 —— api 错误映射按 name 识别为 404（见 app.ts httpStatusForError），与 FlowEngineImpl
 * 的 WorkflowNotFoundError 行为一致，无需 import @dlc/orc-flow。
 *
 * 确定性红线：本文件在 client 侧（非 workflow sandbox），可 import @temporalio/* 与纯逻辑；
 * workflow 代码（workflows.ts）仍保持 sandbox 安全（不 import 本文件）。
 */
import { Client, Connection } from '@temporalio/client';
import type { WorkflowHandle } from '@temporalio/client';
import type {
  AbortPipelineCommand,
  CancelStageCommand,
  FlowEngine,
  PauseCommand,
  ProjectTemplateSnapshot,
  RetryStageSignal,
  StartWorkflowRequest,
  StartWorkflowResult,
  SteerStageCommand,
  SubmitDecisionInput,
  TransitionStageInput,
} from '@dlc/contracts-internal';
import type { FlowTemplate, PipelineJson, StageConfig } from '@dlc/contracts';
import {
  abortPipelineSignal,
  cancelStageSignal,
  steerStageSignal,
  getPipelineQuery,
  getStageConfigsQuery,
  isRunningQuery,
  pauseStageSignal,
  resumeStageSignal,
  retryStageSignal,
  sdlcPipelineWorkflow,
  submitDecisionSignal,
  transitionStageSignal,
  type ReworkLimitsByStage,
} from './workflows.js';
import { startPipeline, toSnapshot, type PipelineTemplateInput } from './client.js';

/** workflow 类型名（ListWorkflowExecutions 过滤；由 @temporalio/workflow 从函数名推断）。 */
const WORKFLOW_TYPE = 'sdlcPipelineWorkflow';

/** createTemporalFlowEngine 可注入项（构造注入：Client / taskQueue / namespace / 模板解析）。 */
export interface TemporalFlowEngineOptions {
  /**
   * 到 Temporal server 的 Client（优先注入；测试用 TestWorkflowEnvironment.connection 构造，
   * 生产用 `new Client({ connection })`）。缺省时用 address 懒建连接（Connection.lazy，
   * 首次 RPC 才实际连接，assemble 不隐式联网）。
   */
  client?: Client;
  /** Temporal frontend gRPC 地址（client 缺省时使用；默认 127.0.0.1:7233）。 */
  address?: string;
  /** workflow 所在 taskQueue（worker 注册的 taskQueue，必须一致）。 */
  taskQueue: string;
  /** namespace（缺省 'default'，与 @dlc/worker server.ts 一致）。 */
  namespace?: string;
  /** 项目 → 流程模板解析（resolveTemplate 转 snapshot；语义对齐 FlowEngineOptions.resolveTemplate）。 */
  resolveTemplate: (projectId: string) => Promise<FlowTemplate>;
  /** 门控调度（阶段 2）：manual 阶段不自动 advance，等 transitionStage Signal；默认 false。 */
  gateManualStages?: boolean;
  /** 小循环自动回流（#2）：失败可重试 + rejectToStepKey → 自动回退重跑；默认 false。 */
  autoRework?: boolean;
  /** 单阶段回退次数上限（防死循环）；默认 3。 */
  maxRollbacks?: number;
  /** CR 打回次数上限（E1，独立于 maxRollbacks）；默认 3。 */
  maxCrRejects?: number;
  /** 打回次数按阶段（模板）可配置（E2）：stageId → {maxRollbacks?, maxCrRejects?}（组合根按模板解析展开）。 */
  reworkLimits?: ReworkLimitsByStage;
  /**
   * 预算熔断（ADR-015 P1）：整条 pipeline 的 token 上限。
   * 显式值优先；缺省读 env `DLC_TOKEN_BUDGET_PER_PIPELINE`（正整数才生效），都没有 = 不限。
   */
  tokenBudget?: number;
  /** 段 A：Agent Profile 决议解析（projectId, stageId → profile 决议；start 时逐阶段展开成纯数据映射）。 */
  agentProfileResolver?: (
    projectId: string,
    stageId: string,
  ) => Promise<{ profileId: string; agentId: string; modelId: string } | null>;
}

/**
 * 模板 → workflow 入参快照（PipelineTemplateInput：nodes + stageConfigs 透传）。
 * 与 orc-flow configService.mergeAndLock 语义对齐的 MVP 版本：stageConfigs 从节点
 * config.humanGate 派生（缺省 gates 空、无 humanGate —— workflow 内 resolveStageConfig
 * 对缺失配置有兜底）；节点级字段（mode / rejectToStepKey / dependsOn）随 nodes 原样透传。
 */
export function templateToSnapshot(
  projectId: string,
  template: FlowTemplate,
): ProjectTemplateSnapshot {
  return toSnapshot(projectId, templateToInput(template));
}

/** 模板 → PipelineTemplateInput（stageConfigs 派生；缺省 gates 空、humanGate 从节点 config 透传）。 */
function templateToInput(template: FlowTemplate): PipelineTemplateInput {
  const stageConfigs: Record<string, StageConfig> = {};
  for (const node of template.nodes) {
    stageConfigs[node.stageId] = {
      templateRef: { id: template.id, version: template.version },
      gates: [],
      ...(node.config?.humanGate !== undefined ? { humanGate: node.config.humanGate } : {}),
    };
  }
  return { id: template.id, version: template.version, nodes: template.nodes, stageConfigs };
}

export class TemporalFlowEngine implements FlowEngine {
  private readonly client: Client;
  private readonly taskQueue: string;
  private readonly namespace: string;
  private readonly resolveTemplate: (projectId: string) => Promise<FlowTemplate>;
  private readonly gateManualStages: boolean;
  private readonly autoRework: boolean;
  private readonly maxRollbacks: number;
  private readonly maxCrRejects: number;
  private readonly reworkLimits: ReworkLimitsByStage | undefined;
  private readonly tokenBudget: number | undefined;
  private readonly agentProfileResolver:
    | ((projectId: string, stageId: string) => Promise<{ profileId: string; agentId: string; modelId: string } | null>)
    | undefined;

  constructor(options: TemporalFlowEngineOptions) {
    this.client =
      options.client ??
      new Client({
        connection: Connection.lazy({ address: options.address ?? '127.0.0.1:7233' }),
        namespace: options.namespace ?? 'default',
      });
    this.taskQueue = options.taskQueue;
    this.namespace = options.namespace ?? 'default';
    this.resolveTemplate = options.resolveTemplate;
    this.gateManualStages = options.gateManualStages ?? false;
    this.autoRework = options.autoRework ?? false;
    this.maxRollbacks = options.maxRollbacks ?? 3;
    this.maxCrRejects = options.maxCrRejects ?? 3;
    this.reworkLimits = options.reworkLimits;
    this.tokenBudget = options.tokenBudget ?? readTokenBudgetFromEnv();
    this.agentProfileResolver = options.agentProfileResolver;
  }

  // =========================================================================
  // FlowEngine 接口（I-08 启动 / I-07 重跑 / I-06 决策 / 门控流转 / I-09 暂停）
  // =========================================================================

  /** 启动 workflow（复用 startPipeline：REJECT_DUPLICATE 防双跑 → alreadyRunning=true）。 */
  async start(req: StartWorkflowRequest): Promise<StartWorkflowResult> {
    const template = await this.resolveTemplate(req.projectId);
    const input = templateToInput(template);
    if (this.agentProfileResolver !== undefined) {
      const agentProfiles: Record<string, { profileId: string; agentId: string; modelId: string }> = {};
      for (const node of template.nodes) {
        const resolved = await this.agentProfileResolver(req.projectId, node.stageId);
        if (resolved !== null) agentProfiles[node.stageId] = resolved;
      }
      if (Object.keys(agentProfiles).length > 0) input.agentProfiles = agentProfiles;
    }
    const { workflowId, alreadyRunning } = await startPipeline(
      this.client,
      req.projectId,
      input,
      {
        taskQueue: this.taskQueue,
        namespace: this.namespace,
        gateManualStages: this.gateManualStages,
        autoRework: this.autoRework,
        maxRollbacks: this.maxRollbacks,
        maxCrRejects: this.maxCrRejects,
        reworkLimits: this.reworkLimits,
        ...(this.tokenBudget !== undefined ? { tokenBudget: this.tokenBudget } : {}),
      },
    );
    return { workflowId, alreadyRunning };
  }

  /** 重跑信号（I-07）：Signal retryStage（异步投递）。 */
  async retryStage(signal: RetryStageSignal): Promise<void> {
    await this.handle(signal.projectId).signal(retryStageSignal, signal);
  }

  /** 提交人工决策（I-06）：Signal submitDecision（异步投递）。 */
  async submitDecision(input: SubmitDecisionInput): Promise<void> {
    await this.handle(input.projectId).signal(submitDecisionSignal, input);
  }

  /** 手动流转 manual 阶段（门控调度，阶段 2）：Signal transitionStage（异步投递）。 */
  async transitionStage(input: TransitionStageInput): Promise<void> {
    await this.handle(input.projectId).signal(transitionStageSignal, input);
  }

  /** 应用暂停/恢复命令（I-09，唯一反向控制）：按 action 分发 pauseStage / resumeStage Signal。 */
  async applyPause(cmd: PauseCommand): Promise<void> {
    const handle = this.handle(cmd.projectId);
    const payload = { projectId: cmd.projectId, stageId: cmd.stageId, reason: cmd.reason };
    if (cmd.action === 'pause') {
      await handle.signal(pauseStageSignal, payload);
    } else {
      await handle.signal(resumeStageSignal, payload);
    }
  }

  /**
   * ADR-015 P0：取消单个阶段 → Signal `cancelStage`。
   * Signal 是异步的（不等 workflow 落态），与 retryStage / applyPause 同一语义；调用方需要确认
   * 落态请用 getPipeline 查询（status=failed + failure.code=USER_CANCELED）。
   */
  async cancelStage(cmd: CancelStageCommand): Promise<void> {
    const handle = this.handle(cmd.projectId);
    await handle.signal(cancelStageSignal, {
      projectId: cmd.projectId,
      stageId: cmd.stageId,
      ...(cmd.by !== undefined ? { by: cmd.by } : {}),
      ...(cmd.reason !== undefined ? { reason: cmd.reason } : {}),
    });
  }

  /**
   * ADR-015 P2：运行中人工插话 → Signal `steerStage`（异步）。
   * 只对当前在飞阶段生效：workflow 取消在飞 activity 并以 epoch+1 重投，累计 steerMessages
   * 随 StageContext 下发；阶段最终仍由结果落态，不新增状态。
   */
  async steerStage(cmd: SteerStageCommand): Promise<void> {
    const handle = this.handle(cmd.projectId);
    await handle.signal(steerStageSignal, {
      projectId: cmd.projectId,
      stageId: cmd.stageId,
      text: cmd.text,
      by: cmd.by,
    });
  }

  /** ADR-015 P0：放弃整条 pipeline → Signal `abortPipeline`（workflow 收口全部未终态阶段后退出）。 */
  async abortPipeline(cmd: AbortPipelineCommand): Promise<void> {
    const handle = this.handle(cmd.projectId);
    await handle.signal(abortPipelineSignal, {
      projectId: cmd.projectId,
      by: cmd.by,
      ...(cmd.reason !== undefined ? { reason: cmd.reason } : {}),
    });
  }

  // =========================================================================
  // 只读观测（Query；对齐 FlowEngineImpl.getPipeline/isRunning/getStageConfigs）
  // =========================================================================

  /** 当前 PipelineJson 快照（Query getPipeline；未启动项目 → WorkflowNotFoundError → api 404）。 */
  async getPipeline(projectId: string): Promise<PipelineJson> {
    return this.handle(projectId).query(getPipelineQuery);
  }

  /** workflow 是否运行中（Query isRunning；未启动项目返回 false，对齐 FlowEngineImpl）。 */
  async isRunning(projectId: string): Promise<boolean> {
    try {
      return await this.handle(projectId).query(isRunningQuery);
    } catch (err) {
      if (err instanceof Error && err.name === 'WorkflowNotFoundError') return false;
      throw err;
    }
  }

  /** 快照的合并后 StageConfig（Query getStageConfigs；对齐 FlowEngineImpl.getStageConfigs）。 */
  async getStageConfigs(projectId: string): Promise<Record<string, StageConfig>> {
    return this.handle(projectId).query(getStageConfigsQuery);
  }

  /** 运行中 workflow 列表（ListWorkflowExecutions：WorkflowType + ExecutionStatus=Running）。 */
  async listRunningWorkflows(): Promise<string[]> {
    const executions = this.client.workflow.list({
      query: `WorkflowType = '${WORKFLOW_TYPE}' AND ExecutionStatus = 'Running'`,
    });
    const ids: string[] = [];
    for await (const info of executions) {
      ids.push(info.workflowId);
    }
    return ids;
  }

  // =========================================================================
  // 内部实现
  // =========================================================================

  /** workflowId = {namespace}:{projectId}（与 startPipeline / FlowEngineImpl 一致）。 */
  private workflowId(projectId: string): string {
    return `${this.namespace}:${projectId}`;
  }

  /** 获取既有 workflow handle（不校验存在性；Query/Signal 调用时由服务端判定）。 */
  private handle(projectId: string): WorkflowHandle<typeof sdlcPipelineWorkflow> {
    return this.client.workflow.getHandle<typeof sdlcPipelineWorkflow>(this.workflowId(projectId));
  }
}

/** 导出工厂（组合根接线入口：api compose.ts 装配时调用）。 */
export function createTemporalFlowEngine(
  options: TemporalFlowEngineOptions,
): TemporalFlowEngine {
  return new TemporalFlowEngine(options);
}

/**
 * env 兜底读取（ADR-015 P1）：`DLC_TOKEN_BUDGET_PER_PIPELINE` 只接受正整数。
 * 非法值/未设 → undefined（不限），不抛错——启动期拼错一个 env 不该让整条平台起不来。
 */
function readTokenBudgetFromEnv(): number | undefined {
  const raw = process.env.DLC_TOKEN_BUDGET_PER_PIPELINE;
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}
