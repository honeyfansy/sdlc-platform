/**
 * @dlc/orc-flow — M-ORC-01 流程引擎（P1 实现）。
 *
 * 职责（DEVELOPMENT.md §4 / 接缝设计 v0.3）：
 *  - 五阶段编排（Requirements→Architecture→Development→Testing→Documentation）
 *  - 状态机唯一写者（StageState.status 只经 StageStateMachine 变更，AT-3）
 *  - 断点续跑（pipeline.json 快照重生成，断点即各阶段状态）
 *
 * 组件：
 *  - FlowTemplateInterpreter —— F-1000 DAG 解释器（Kahn 拓扑排序 + 环检测 + readiness 门）
 *  - StageStateMachine —— 7 态状态机（唯一写者）
 *  - PipelineRegenerator —— pipeline.json 重生成（纯函数）
 *  - FlowEngineImpl —— 引擎核心（start/retryStage/submitDecision/applyPause）
 *
 * 架构：只依赖 @dlc/contracts（数据）+ @dlc/contracts-internal（服务接缝，构造器注入）。
 */
export { PACKAGE_NAME, PACKAGE_VERSION } from './package-meta.js';
export {
  FlowTemplateInterpreter,
  buildExecutionPlan,
  isStageReady,
  type ExecutionPlan,
  type ReadinessGateInput,
  type ReadinessVerdict,
  type TemplateLike,
} from './template-interpreter.js';
export {
  StageStateMachine,
  STAGE_STATUSES,
  bumpVersion,
  type StageStatus,
} from './state-machine.js';
export { PipelineRegenerator, regeneratePipeline } from './pipeline-regenerator.js';
export { DEFAULT_TEMPLATE } from './default-template.js';
// 读模型外置（第三步）：pipeline 状态快照存储（内存 MVP / Postgres 真实落库 + 幂等建表）。
export {
  InMemoryPipelineStateStore,
  type PipelineStateStore,
} from './pipeline-state-store.js';
export {
  PostgresPipelineStateStore,
  ensureProjectSnapshotSchema,
  type PostgresPipelineStateStoreOptions,
} from './postgres-pipeline-state-store.js';
// 审计日志（第四步，N-08 审计要求）：append-only 审计链（内存 MVP / Postgres 真实落库 + 幂等建表）。
export {
  InMemoryAuditRepository,
  type AuditAction,
  type AuditListFilter,
  type AuditRecord,
  type AuditRepository,
} from './audit-repository.js';
export {
  PostgresAuditRepository,
  ensureAuditLogSchema,
  type PostgresAuditRepositoryOptions,
} from './postgres-audit-repository.js';
// 校验历史（缺口⑤）：append-only 校验留痕（内存 MVP / Postgres 真实落库 + 幂等建表）。
export {
  InMemoryValidationHistory,
  type ValidationHistory,
  type ValidationOutcome,
  type ValidationRecord,
} from './validation-history.js';
export {
  PostgresValidationHistory,
  ensureValidationHistorySchema,
  type PostgresValidationHistoryOptions,
} from './postgres-validation-history.js';
// SK-04 测试环节（B2）：档位分类 / 承诺登记 / 双时点调度 / L1 检查（见 src/sk04/README.md）。
export * from './sk04/index.js';
export {
  FlowEngineImpl,
  type FlowEngineOptions,
  type WorkflowRuntime,
} from './flow-engine.js';
export {
  resolveAgentProfile,
  type AgentProfileChain,
  type AgentProfileDefinition,
  type AgentProfileResolution,
} from './agent-profile.js';
export {
  EngineError,
  StageNotFoundError,
  StateGuardError,
  TemplateCycleError,
  TemplateValidationError,
  WorkflowNotFoundError,
} from './errors.js';
export type {
  ArtifactStore,
  ConfigService,
  FlowEngine,
  GateChain,
  HITLOrchestrator,
  Observability,
  PauseCommand,
  RetryStageSignal,
  StartWorkflowRequest,
  StartWorkflowResult,
  SubmitDecisionInput,
  ToolExecutor,
} from '@dlc/contracts-internal';
