/**
 * 前端最小契约类型。
 *
 * 字段对齐 packages/contracts/src/generated/types.ts（S0-2 三端生成链），
 * 但只抄前端页面要用的字段，且不 import 后端包 —— 避免前端与后端 monorepo 包耦合。
 * 后端契约变更时，请以 generated/types.ts 为准人工同步本文件。
 */

/** 契约#2 项目执行状态快照（运行时单真相） */
export interface PipelineJson {
  projectId: string;
  templateRef: TemplateRef;
  stages: Record<string, StageState>;
}

/** FlowTemplate 引用（pipeline.json 内） */
export interface TemplateRef {
  id: string;
  version: string;
}

/** 契约#2 阶段状态（pipeline.json 内，编排层内部） */
export interface StageState {
  status: StageStatus;
  prevStatus?: 'pending' | 'in-progress';
  mode: 'ai' | 'manual' | 'skip';
  artifacts: ArtifactRef[];
  /** git 产物引用（可选；旧运行无此字段）：产码阶段（develop、test-case 等，ADR-002 C3 泛化）的 GitLab 分支引用产物 */
  gitRef?: GitRef;
  gateReport?: GateReport;
  failure?: {
    code?: string;
    reason?: string;
    retryable?: boolean;
    occurredAt?: string;
    attempts?: number;
  };
  basedOn?: Record<string, string>;
  l3BlockStreak?: number;
  /** 阶段执行尝试历史（追加式、只读展示）：初始执行 + 每次重试/打回各一条 */
  attempts?: StageAttempt[];
  updatedAt: string;
}

/** 契约#2 阶段单次执行尝试记录（pipeline.json 内只读历史，成功后仍保留失败留痕） */
export interface StageAttempt {
  seq: number;
  startedAt: string;
  endedAt: string;
  status: StageStatus;
  failure?: {
    code?: string;
    reason?: string;
    retryable?: boolean;
    occurredAt?: string;
  };
  gateReport?: GateReport;
  trigger?:
    | 'initial'
    | 'auto-rework'
    | 'retry'
    | 'reject'
    | 'request-changes'
    | 'transition'
    | 'approve';
}

export type StageStatus =
  | 'pending'
  | 'in-progress'
  | 'needs-review'
  | 'done'
  | 'blocked'
  | 'failed'
  | 'skipped'
  | 'back-to-spec-pending';

/** git 产物分支引用：产码阶段（develop、test-case 等，ADR-002 C3 泛化）产物 = GitLab 分支 + commit */
export interface GitRef {
  repo: string;
  branch: string;
  /** push 后回查的完整 commit SHA（小写 hex40） */
  commitSha: string;
  /**
   * GitLab 上该 commit 的网页地址（可选：前端从 repo+sha 推导）。
   * 推导规则见 src/utils/gitRef.ts：后端回填时直接采用；测试仓等可经构建期
   * 环境变量 DLC_GIT_WEB_BASE 按 clone host 覆盖推导基址（ADR-002 行动 10）。
   */
  webUrl?: string;
}

/** 契约#2 产物引用（Claim Check） */
export interface ArtifactRef {
  artifactId: string;
  type: 'req-doc' | 'arch-doc' | 'code' | 'test-case' | 'test-strategy' | 'doc';
  stage: string;
  version: string;
  uri: string;
  checksum: string;
  producedBy?: string;
  metaHeader?: MetaHeader;
}

/** 产物元信息头（契约#1 元信息头：type / stage / generated_at，L1 强制） */
export interface MetaHeader {
  type: string;
  stage: string;
  generated_at: string;
  contractVersion: string;
  based_on: Record<string, string>;
}

/** POST /api/v1/artifacts 写入引用：ArtifactRef 之上要求 metaHeader 必填 */
export type ArtifactPutRef = ArtifactRef & { metaHeader: MetaHeader };

/** POST /api/v1/artifacts 请求体（ArtifactPutInput） */
export interface ArtifactPutInput {
  ref: ArtifactPutRef;
  content: string;
}

/** GET /api/v1/artifacts/:artifactId 响应（ArtifactResolveResult） */
export interface ArtifactResolveResult {
  content: string;
  checksum: string;
}

/** 契约#3 门禁结果 */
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

// ===========================================================================
// 以下为页面 → @dlc/api 的路由级请求/响应契约（对齐 packages/api/src/app.ts + schemas.ts）
// ===========================================================================

/** GET /api/v1/health */
export interface HealthResult {
  ok: boolean;
  service: string;
}

/** POST /api/v1/projects/:projectId/start（StartWorkflowResult） */
export interface StartWorkflowResult {
  workflowId: string;
  /** true = 二次触发被 REJECT_DUPLICATE 拒绝（防双跑），返回原 handle */
  alreadyRunning: boolean;
}

/** GET /api/v1/projects/:projectId/running */
export interface RunningResult {
  running: boolean;
}

/** GET /api/v1/projects/:projectId/stage-configs → Record<stageId, StageConfig>（G-04 契约批次） */
export type StageConfigsResult = Record<string, StageConfig>;

/** 契约#1 执行单元配置（人工把关三档 tier 在此，WBS 4.3） */
export interface StageConfig {
  templateRef: TemplateRef;
  promptRef?: string;
  agent?: string;
  prevHooks?: string[];
  postHooks?: string[];
  gates: GateConfig[];
  humanGate?: HumanGateConfig;
}

/** 契约#4 人工把关配置（StageConfig 内嵌） */
export interface HumanGateConfig {
  enabled: boolean;
  /** 人工 Gate 三档分级：auto 自动 / conditional 条件暂停 / boundary 边界必验 */
  tier?: 'auto' | 'conditional' | 'boundary';
  reviewerRoles?: string[];
  nodes?: ('dev-verify' | 'doc-archive' | 'test-case-review')[];
  timeoutPolicy?: {
    after: number;
    action: 'escalate' | 'auto-pass' | 'auto-block';
  };
  blocking?: boolean;
}

/** 契约#3 门禁配置（L1/L2/L3） */
export interface GateConfig {
  l1?: { schema?: string };
  l2?: { rules?: string[] };
  l3?: { evaluatorRef: string; mode: 'shadow' | 'block' };
}

/** 审批决策值（契约#4 HumanGateDecision.decision） */
export type HumanDecisionValue = 'approve' | 'reject' | 'request-changes';

/** 契约#4 人工把关决策（命令模式） */
export interface HumanGateDecision {
  decision: HumanDecisionValue;
  reviewer: string;
  comment?: string;
  timestamp: string;
}

/** POST /api/v1/stages/:stageId/decisions 请求体（SubmitDecisionInput，FR-01 幂等信封） */
export interface SubmitDecisionInput {
  requestId: string;
  projectId: string;
  stageId: string;
  decision: HumanGateDecision;
}

/** POST /api/v1/stages/:stageId/retry 请求体（RetryStageSignal） */
export interface RetryStageSignal {
  requestId: string;
  projectId: string;
  stageId: string;
  /** 打回原因，重执行时作为改进输入（F-403） */
  reason?: string;
}

/** POST /api/v1/stages/:stageId/transition 请求体（TransitionStageInput，门控流转：manual 阶段手动推进） */
export interface TransitionStageInput {
  requestId: string;
  projectId: string;
  stageId: string;
}

/** 写命令（decisions / retry / start）成功响应 */
export interface OkResult {
  ok: boolean;
}
