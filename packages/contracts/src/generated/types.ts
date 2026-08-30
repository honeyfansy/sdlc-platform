/*
 * DO NOT EDIT — 本文件由 scripts/generate-ts.mjs 自动生成（S0-2 三端生成链）
 * 单一事实源：src/schemas/*.schema.json（json-schema-to-typescript 15.0.4, draft-07）
 * 改动请修改 schema 后运行 npm run generate:ts；手改生成物会被 CI 拒绝
 */

/**
 * 聚合根：20 个契约 schema 的 definitions 容器（仅用于代码生成，不做校验）
 */
/**
 * 契约#2 产物引用（Claim Check）
 */
export interface ArtifactRef {
  artifactId: string;
  type: 'req-doc' | 'arch-doc' | 'code' | 'test-case' | 'test-strategy' | 'doc';
  stage: string;
  version: string;
  uri: string;
  checksum: string;
  producedBy?: string;
  metaHeader: MetaHeader;
}
/**
 * 产物元信息头（L1 强制）
 */
export interface MetaHeader {
  type: string;
  stage: string;
  generated_at: string;
  contractVersion: string;
  based_on: {
    [k: string]: string;
  };
}
/**
 * FR-01 审批/重跑命令统一信封（幂等）
 */
export interface CommandEnvelope {
  requestId: string;
  traceId: string;
  projectId: string;
  stageId: string;
  action: 'approve' | 'reject' | 'request-changes' | 'retry-stage';
  actor: string;
  payload?: {};
  timestamp: string;
}
/**
 * F-1000 依赖边（readiness 门语义）
 */
export interface DependsOn {
  nodeId: string;
  artifactTypes?: string[];
  waitFor: 'all' | 'any';
  optional?: boolean;
}
export interface Failure {
  code: string;
  reason: string;
  retryable: boolean;
}
/**
 * F-1000 数据驱动流程引擎：流程编排定义（设计时单真相）
 */
export interface FlowTemplate {
  id: string;
  version: string;
  name: string;
  scope: 'global' | 'team' | 'project';
  nodes: StageNode[];
  status: 'draft' | 'in-review' | 'active' | 'superseded';
  changelog?: string;
  createdAt?: string;
  updatedAt?: string;
}
/**
 * F-1000 流程模板中的阶段节点（DAG 节点）
 */
export interface StageNode {
  stageId: string;
  libraryRef:
    'prepare' | 'req' | 'arch' | 'test-prep' | 'test-case' | 'dev' | 'test' | 'doc' | 'cicd';
  dependsOn: DependsOn[];
  optional?: boolean;
  mode?: 'ai' | 'manual' | 'skip';
  /**
   * 打回/回退目标阶段：request-changes/reject 时回退到该阶段（如 test 失败回退到 dev 而非 code-review）；缺省=重做当前阶段
   */
  rejectToStepKey?: string;
  config?: StageConfigOverride;
}
/**
 * F-1000 阶段内部配置覆盖
 */
export interface StageConfigOverride {
  artifactTypes?: string[];
  gates?: GateConfig;
  promptRef?: string;
  humanGate?: HumanGateConfig;
  /**
   * 产物生成前的 hook id 列表（拉上游产物/准备 workspace/注入上下文），G-10 M-HOOK-01
   */
  prevHooks?: string[];
  /**
   * 产物生成后的 hook id 列表（门禁/规范/lint/覆盖率，可阻断），G-10 M-HOOK-01
   */
  postHooks?: string[];
}
/**
 * 契约#3 门禁配置（L1/L2/L3）
 */
export interface GateConfig {
  l1?: {
    schema?: string;
  };
  l2?: {
    rules?: string[];
  };
  l3?: {
    evaluatorRef: string;
    mode: 'shadow' | 'block';
  };
}
/**
 * 契约#4 人工把关配置（StageConfig 内嵌）
 */
export interface HumanGateConfig {
  enabled: boolean;
  /**
   * 人工 Gate 三档分级（WBS 4.3）：auto 自动（仅预设规则常规出口+10%抽检兜底）、conditional 条件暂停（高危出口）、boundary 边界必验（AI 产物首次进生产强制人工）
   */
  tier?: 'auto' | 'conditional' | 'boundary';
  reviewerRoles?: string[];
  nodes?: ('dev-verify' | 'doc-archive' | 'test-case-review')[];
  timeoutPolicy?: {
    after: number;
    action: 'escalate' | 'auto-pass' | 'auto-block';
  };
  blocking?: boolean;
}
/**
 * 契约#3 门禁结果
 */
export interface GateReport {
  l1?: {
    passed?: boolean;
    errors?: string[];
  };
  l2?: {
    passed?: boolean;
    violations?: string[];
  };
  l3?: {
    score?: number;
    risk?: 'low' | 'medium' | 'high';
    flagged?: boolean;
  };
  decision: 'pass' | 'block' | 'flag';
  decidedBy: 'l1' | 'l2' | 'l3' | 'human';
  evidenceRef?: string;
}
/**
 * 契约#4 人工把关决策（命令模式）
 */
export interface HumanGateDecision {
  decision: 'approve' | 'reject' | 'request-changes';
  reviewer: string;
  comment?: string;
  timestamp: string;
}
export interface Metrics {
  tokens: number;
  durationMs: number;
  retries: number;
}
/**
 * 契约#2 项目执行状态快照（运行时单真相）
 */
export interface PipelineJson {
  projectId: string;
  templateRef: TemplateRef;
  stages: {
    [k: string]: StageState;
  };
}
export interface TemplateRef {
  id: string;
  version: string;
}
/**
 * 契约#2 阶段状态（pipeline.json 内，编排层内部）
 */
export interface StageState {
  status:
    | 'pending'
    | 'in-progress'
    | 'needs-review'
    | 'done'
    | 'blocked'
    | 'failed'
    | 'skipped'
    | 'back-to-spec-pending';
  prevStatus?: 'pending' | 'in-progress';
  mode: 'ai' | 'manual' | 'skip';
  artifacts: ArtifactRef[];
  gateReport?: GateReport;
  failure?: {
    code?: string;
    reason?: string;
    retryable?: boolean;
    occurredAt?: string;
    attempts?: number;
  };
  basedOn?: {
    [k: string]: string;
  };
  l3BlockStreak?: number;
  updatedAt: string;
}
/**
 * 契约#1 执行单元配置
 */
export interface StageConfig {
  templateRef: TemplateRef;
  promptRef?: string;
  /**
   * 执行体/agent 选择（execution seam 的 provider id，如 openhands/mock）
   */
  agent?: string;
  /**
   * 前置 hook id 列表（产物生成前：拉上游产物/准备 workspace/注入上下文）
   */
  prevHooks?: string[];
  /**
   * 后置 hook id 列表（产物生成后：门禁/规范/lint/覆盖率，可阻断）
   */
  postHooks?: string[];
  gates: GateConfig[];
  humanGate?: HumanGateConfig;
}
/**
 * 契约#1 执行单元输入上下文
 */
export interface StageContext {
  projectId: string;
  stageId: 'prepare' | 'req' | 'arch' | 'test-prep' | 'test-case' | 'dev' | 'test' | 'doc' | 'cicd';
  stageInputs: ArtifactRef[];
  goalRef?: string;
  traceId: string;
}
/**
 * 契约#1 执行单元输出
 */
export interface StageResult {
  status: 'SUCCESS' | 'FAILED' | 'GATE_BLOCKED' | 'NEEDS_REVIEW';
  artifacts: ArtifactRef[];
  gateReport?: GateReport;
  failure?: Failure;
  metrics: Metrics;
}
/**
 * 契约#5 观测事件（span 树节点）
 */
export interface TraceEvent {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  type: 'stage-start' | 'stage-end' | 'gate' | 'human-gate' | 'tool-call' | 'back-to-spec';
  stageId?: string;
  status?: string;
  channel?: 'orchestration' | 'sidecar';
  metrics?: {
    tokens?: number;
    durationMs?: number;
  };
  timestamp: string;
}
