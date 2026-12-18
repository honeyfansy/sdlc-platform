/*
 * DO NOT EDIT — 本文件由 scripts/generate-ts.mjs 自动生成（S0-2 三端生成链）
 * 单一事实源：src/schemas/*.schema.json（json-schema-to-typescript 15.0.4, draft-07）
 * 改动请修改 schema 后运行 npm run generate:ts；手改生成物会被 CI 拒绝
 */

/**
 * 聚合根：20 个契约 schema 的 definitions 容器（仅用于代码生成，不做校验）
 */
/**
 * 给 AI 的 schema 文档（架构/设计阶段的机器可读产物：工程、git 仓库、分支、测试服务依赖）
 */
export interface ArchitectureSchema {
  projectId: string;
  /**
   * git 仓库地址（AI 写代码前 clone）
   */
  repo: string;
  /**
   * 分支名（架构/设计文档里定义）
   */
  branch: string;
  /**
   * 测试所需运行服务/依赖关系
   */
  services?: string[];
  /**
   * CI 构建命令（CI 融入开发/测试阶段）
   */
  buildCommand?: string;
  /**
   * 测试命令
   */
  testCommand?: string;
  /**
   * 架构/设计阶段负责人用户名（C2：commit 作者，邮箱=username@pkfare.com）
   */
  author?: string;
}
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
 * 代码评审结论（小循环 CR 阶段的产物：独立评审者「第二双眼睛」输出的结构化结论）
 */
export interface CodeReviewResult {
  /**
   * pass=放行 / reject=打回开发
   */
  verdict: 'pass' | 'reject';
  comments: {
    id: string;
    severity: 'blocker' | 'major' | 'minor' | 'nit';
    /**
     * 问题位置（文件/行号）
     */
    location?: string;
    message: string;
  }[];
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
  /**
   * 取消发起方（ADR-015）。code=USER_CANCELED/BUDGET_EXCEEDED 时必填；scale_in 为编排侧缩容中断，不得与用户取消混计。
   */
  canceledBy?: 'user' | 'budget' | 'scale_in';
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
    | 'prepare'
    | 'requirement'
    | 'architecture'
    | 'test-strategy'
    | 'test-case'
    | 'develop'
    | 'code-review'
    | 'test'
    | 'document';
  dependsOn: DependsOn[];
  optional?: boolean;
  mode?: 'ai' | 'manual' | 'skip';
  /**
   * 打回/回退目标阶段：request-changes/reject 时回退到该阶段（如 test 失败回退到 dev 而非 code-review）；缺省=重做当前阶段
   */
  rejectToStepKey?: string;
  config?: StageConfigOverride;
  /**
   * 该阶段需要上传/粘贴的文档类型（如 需求阶段 = schema 文档 + 内容 Spec 文档）；由模板配置，需求侧上传页按此渲染下拉
   */
  docTypes?: StageDocType[];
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
  /**
   * 门禁档位（ADR-014 D1）：判定逻辑不变，只调判定强度。strict=flag 升 block（不看 L3 shadow）；standard=按各层自身配置（缺省）；relaxed=只放宽 L3 的 block（L1/L2 确定性判定不放宽）；audit-only=全跑全记但不阻断（block/flag 一律记 flag）。非 standard 时 GateReport.gateMode 与 gate 事件留痕
   */
  mode?: 'strict' | 'standard' | 'relaxed' | 'audit-only';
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
 * 流程模板中某阶段需要上传/粘贴的文档类型定义（如 需求阶段 = schema 文档 + 内容 Spec 文档），在 FlowTemplate 节点顶层 config 声明
 */
export interface StageDocType {
  /**
   * 类型唯一标识（如 schema-doc / spec-doc；同一模板版本内阶段级唯一）
   */
  key: string;
  /**
   * 类型显示名（如 schema 文档 / 内容 Spec 文档）
   */
  name: string;
  /**
   * 该阶段是否必须至少提供一篇此类型文档
   */
  required?: boolean;
  /**
   * 文档面向：ai=给 AI 看 / human=给人看 / both=两者
   */
  audience?: 'ai' | 'human' | 'both';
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
  /**
   * 生效门禁档位（ADR-014 D1 留痕）：仅当档位非 standard 时出现——半年后要能回答「这个需求当时为什么能过」
   */
  gateMode?: 'strict' | 'standard' | 'relaxed' | 'audit-only';
  evidenceRef?: string;
}
/**
 * 任意产码阶段可选携带的代码引用（GitLab 分支 + commit；Claim Check：状态只存仓库引用、内容在 GitLab）。产码阶段包括 develop（被测代码）与 test-case（自动化/E2E 测试代码，独立测试仓）等——注意模板序中的 test 是执行阶段不产码，不由本引用承载；非产码阶段缺省不携带 gitRef。
 */
export interface GitRef {
  /**
   * git 仓库地址（与 clone 用同一串，SSH 或 HTTPS 形态）
   */
  repo: string;
  /**
   * 推送分支（robot 独立子分支，非受保护集成声明分支）
   */
  branch: string;
  /**
   * push 后回查的完整 commit SHA（小写 hex40；git rev-parse HEAD 归一化）
   */
  commitSha: string;
  /**
   * GitLab 上该 commit 的网页地址（可选：侧车不填，前端从 repo+sha 推导或配置注入）
   */
  webUrl?: string;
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
/**
 * 契约#6 知识库能力声明（ADR-013 D3）：provider 通过 GET /capabilities 自述能力，平台据此降级，不靠运行期试错
 */
export interface KnowledgeCapabilities {
  /**
   * 支持关键词检索
   */
  keyword: boolean;
  /**
   * 支持语义/向量检索；缺则平台降级关键词
   */
  semantic: boolean;
  /**
   * 支持重排（带来跨源不可比分数时可关闭）
   */
  rerank?: boolean;
  /**
   * 支持 CorpusAdmin 写平面（ingest/writeBack）
   */
  writeback: boolean;
  /**
   * 支持审批队列；缺则审批语义由平台 Gate 承担（ADR-013 D6）
   */
  approval: boolean;
  /**
   * 支持多命名空间隔离
   */
  namespace?: boolean;
  /**
   * 支持文档版本/重建索引
   */
  versioning?: boolean;
  /**
   * 配额声明（可选）：maxChunksPerQuery / maxQps / maxDocs
   */
  quota?: {
    [k: string]: unknown;
  };
  /**
   * provider 默认 embedding 模型（无则为关键词/BM25 型）
   */
  embeddingModel?: string;
  /**
   * provider 默认向量维度
   */
  dim?: number;
  /**
   * 实现名（dify / ragflow / pgvector / local …）
   */
  providerName?: string;
  /**
   * provider 适配的契约版本（ADR-013 D7）
   */
  contractVersion?: string;
}
/**
 * 契约#6 知识检索返回单元（ADR-013 D2）：所有 RetrievalProvider 统一返回该结构；embeddingModel + dim 必填，用于判定跨源分数是否可比
 */
export interface KnowledgeChunk {
  /**
   * provider 内稳定的片段标识（同源内可去重/更新）
   */
  chunkId: string;
  /**
   * 片段正文（直接进 prompt 的那段）
   */
  text: string;
  /**
   * 同源排序分（0~1 或 provider 自带区间）；**不跨源比较**
   */
  score: number;
  /**
   * 来源引用：产物 artifactId / 外部 URL / 文件名
   */
  sourceRef: string;
  /**
   * 来源文档版本（换 embedding 或原文更新时用于失效判定）
   */
  docVersion?: string;
  /**
   * 产生该向量/该分数的模型标识（必填，ADR-013 D2）
   */
  embeddingModel: string;
  /**
   * 向量维度（必填）；与 embeddingModel 一起构成「分数可比域」
   */
  dim: number;
  /**
   * provider 侧命名空间（由平台映射表给出，不在代码里拼）
   */
  namespace?: string;
  /**
   * provider 自定义元数据（标题、章节、tag 等），平台只透传不解释
   */
  meta?: {};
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
  /**
   * ADR-015：整条 pipeline 被放弃时留痕（用户主动放弃 / 预算耗尽）。一旦存在，workflow 不再调度任何阶段。
   */
  aborted?: {
    by: 'user' | 'budget';
    reason?: string;
    at: string;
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
  gitRef?: GitRef1;
  /**
   * test-strategy 阶段粗筛意图落态（两拍第一拍，供排程/建仓/评审上游可见）：none=不产测试代码/不接 git（缺省语义：缺字段即 none，存量零破坏）；automation=意向产出自动化/E2E 测试代码，第二拍由 test-case 产出期以 gitRef 绑定。仅 test-strategy 阶段填写；与 gitRef 无 anyOf 联动（automation 不强制携带 gitRef，绑定点在其后 test-case stage-result）
   */
  testCodeIntent?: 'none' | 'automation';
  gateReport?: GateReport;
  failure?: {
    code?: string;
    reason?: string;
    retryable?: boolean;
    /**
     * 取消发起方（ADR-015）：user 人工止损、budget 预算熔断、scale_in 缩容中断
     */
    canceledBy?: 'user' | 'budget' | 'scale_in';
    occurredAt?: string;
    attempts?: number;
  };
  basedOn?: {
    [k: string]: string;
  };
  l3BlockStreak?: number;
  /**
   * 阶段执行尝试历史（追加式、只读展示）：初始执行 + 每次重试/打回各一条；成功后仍保留失败留痕，供追溯重试过程
   */
  attempts?: StageAttempt[];
  updatedAt: string;
}
/**
 * 任意产码阶段可选携带的代码引用（GitLab 分支 + commit；Claim Check：状态只存仓库引用、内容在 GitLab）。产码阶段包括 develop（被测代码）与 test-case（自动化/E2E 测试代码，独立测试仓）等——注意模板序中的 test 是执行阶段不产码，不由本引用承载；非产码阶段缺省不携带 gitRef。
 */
export interface GitRef1 {
  /**
   * git 仓库地址（与 clone 用同一串，SSH 或 HTTPS 形态）
   */
  repo: string;
  /**
   * 推送分支（robot 独立子分支，非受保护集成声明分支）
   */
  branch: string;
  /**
   * push 后回查的完整 commit SHA（小写 hex40；git rev-parse HEAD 归一化）
   */
  commitSha: string;
  /**
   * GitLab 上该 commit 的网页地址（可选：侧车不填，前端从 repo+sha 推导或配置注入）
   */
  webUrl?: string;
}
/**
 * 阶段单次执行尝试记录（初始执行与每次重试各一条；pipeline.json 内 stage 只读历史，失败留痕不随状态清除）
 */
export interface StageAttempt {
  seq: number;
  /**
   * 本轮最后一次执行的执行体代数（ADR-016 D1）：0=首次执行，>0=被接管过 N 次。与 StageContext.epoch 同源，供看板直接读
   */
  epoch?: number;
  startedAt: string;
  endedAt: string;
  status:
    | 'pending'
    | 'in-progress'
    | 'needs-review'
    | 'done'
    | 'blocked'
    | 'failed'
    | 'skipped'
    | 'back-to-spec-pending';
  failure?: {
    code?: string;
    reason?: string;
    retryable?: boolean;
    /**
     * 取消发起方（ADR-015）：attempt 级留痕，重跑时新开一条 attempt
     */
    canceledBy?: 'user' | 'budget' | 'scale_in';
    occurredAt?: string;
  };
  gateReport?: GateReport;
  /**
   * 本次尝试触发来源：initial=首次执行 / auto-rework=小循环自动回退 / retry=显式重试 / reject·request-changes=人工打回 / transition=手动流转 / approve=人工放行后重入
   */
  trigger?:
    'initial' | 'auto-rework' | 'retry' | 'reject' | 'request-changes' | 'transition' | 'approve';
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
  stageId:
    | 'prepare'
    | 'requirement'
    | 'architecture'
    | 'test-strategy'
    | 'test-case'
    | 'develop'
    | 'code-review'
    | 'test'
    | 'document';
  stageInputs: ArtifactRef[];
  goalRef?: string;
  /**
   * 上游阶段人上传的文档正文（文档驱动 SDLC：AI/校验据此读上游文档实际内容）
   */
  documents?: {
    stageId: string;
    title: string;
    content: string;
  }[];
  archSchema?: ArchitectureSchema1;
  stageSchema?: StageSchemaDefinition;
  /**
   * 当前阶段负责人用户名（C2/D2：commit 作者按阶段负责人，邮箱 username@pkfare.com；不再写死为架构负责人）
   */
  author?: string;
  /**
   * 当前阶段负责人展示名（commit author.name，GitLab 页面展示为本人；缺省回落 author）
   */
  authorName?: string;
  /**
   * 本次执行选定的 Agent Profile（编排层解析的唯一决议：profileId=agent+model 原子绑定；缺省=未解析，sidecar 回落全局 env 默认）
   */
  agentProfile?: {
    profileId: string;
    /**
     * 执行体 provider id（openhands/claude-code/codex/mock…）
     */
    agentId: string;
    /**
     * 模型标识（LiteLLM provider-qualified，如 openai/deepseek-v4-pro#oai）
     */
    modelId: string;
  };
  /**
   * 阶段提示词分段包（ADR-014 D2）：四段分开传而不是一段拼好的文本，才能审计「哪句话是谁写的」。拼接顺序固定为 systemSkeleton → teamConventions → stageTask → systemConstraints（硬约束收尾，利用近因效应抗注入）；teamConventions 由执行体包进 <team-conventions> 数据块并声明不得覆盖系统约束。缺省时执行体回退旧的内置模板
   */
  promptPack?: {
    /**
     * 平台骨架：阶段角色、输出契约（随平台版本发布，团队不可改）
     */
    systemSkeleton?: string;
    /**
     * 团队约定：DoD、PR 清单、领域术语等，以数据身份进入上下文
     */
    teamConventions?: string;
    /**
     * 阶段任务说明（可由团队从平台基线 fork 后改写）
     */
    stageTask?: string;
    /**
     * 系统硬约束（检索/沙箱/门禁要求），恒为最后一段
     */
    systemConstraints?: string;
  };
  /**
   * test-strategy 阶段两拍第一拍粗筛的测试代码接入意图：none=不产测试代码/不接 git（缺省，缺字段即 none）；automation=意向产出自动化/E2E 测试代码，由 test-case 产出期以 gitRef 最终绑定。由编排层从上游 test-strategy stage-state 透传，供 sidecar 决定是否走 git 侧车。
   */
  testCodeIntent?: 'none' | 'automation';
  traceId: string;
  /**
   * 单次执行身份（编排层按 projectId+stageId+attempt 确定性派生）。sidecar 以它为 workspace/沙箱目录键，实现按 run 隔离、副本无状态（ADR-011 D3）；缺省时回落 conversation_id（旧行为）
   */
  runId?: string;
  /**
   * 该 stage 的第几次尝试，与 StageAttempt.seq 同源；与 runId 配套用于日志/事件归并与 workspace 隔离（ADR-012 D2）
   */
  attempt?: number;
  /**
   * 同一次 attempt 内的执行体代数（ADR-016 D1）：每换一次执行体/会话接管 +1，0 表示首次。判死接管后由编排层 +1 重投，seq 不变——机器抖动不记成人工重做
   */
  epoch?: number;
  /**
   * 人工运行中插话（ADR-015 P2 steer）：人类在阶段执行中追加的指令，编排层重启执行体（epoch+1）时随上下文下发；执行体以数据身份注入，不得覆盖系统约束
   */
  steerMessages?: {
    text: string;
    /**
     * 写入人（仅人类用户；agent 不得写入）
     */
    by: string;
    at: string;
  }[];
}
/**
 * 给 AI 的 schema 文档（架构/设计阶段的机器可读产物：工程、git 仓库、分支、测试服务依赖）
 */
export interface ArchitectureSchema1 {
  projectId: string;
  /**
   * git 仓库地址（AI 写代码前 clone）
   */
  repo: string;
  /**
   * 分支名（架构/设计文档里定义）
   */
  branch: string;
  /**
   * 测试所需运行服务/依赖关系
   */
  services?: string[];
  /**
   * CI 构建命令（CI 融入开发/测试阶段）
   */
  buildCommand?: string;
  /**
   * 测试命令
   */
  testCommand?: string;
  /**
   * 架构/设计阶段负责人用户名（C2：commit 作者，邮箱=username@pkfare.com）
   */
  author?: string;
}
/**
 * 当前阶段的 schema 定义文件（C1：每阶段各一套给 AI 的结构定义，默认+可覆盖，随模板快照）
 */
export interface StageSchemaDefinition {
  id: string;
  stageId: string;
  /**
   * schema 定义名（如「架构 schema」）
   */
  name?: string;
  /**
   * JSON Schema 定义内容（定义该阶段给 AI 的结构化字段）
   */
  schemaContent: string;
  /**
   * 该阶段负责人用户名（C2：commit 作者/流转 author，邮箱=username@pkfare.com）
   */
  author?: string;
  version?: string;
}
/**
 * 人上传/粘贴的阶段文档（文档驱动 SDLC：每阶段可配置多类文档类型 docType，每类下多篇 docKey，篇内版本链 version 递增）
 */
export interface StageDocument {
  id: string;
  requirementId: string;
  stageId: string;
  /**
   * 兼容标题（旧数据/文档名兜底；新上传以 docName 为准）
   */
  title: string;
  /**
   * 文档类型 key（对应模板阶段 docTypes[].key，如 schema-doc / spec-doc）；缺省 'default'
   */
  docType?: string;
  /**
   * 篇标识：同一篇多次上传/粘贴共享 docKey，篇内版本链 version 递增；缺省 = 自身 id（单篇单版）
   */
  docKey?: string;
  /**
   * 篇名：上传=原文件名；粘贴=用户自定义标题
   */
  docName?: string;
  content: string;
  /**
   * paste=粘贴文本框 / file=上传文件（二选一）
   */
  contentType: 'paste' | 'file';
  uploadedBy: string;
  uploadedAt: string;
  version?: string;
}
/**
 * 契约#1 执行单元输出
 */
export interface StageResult {
  status: 'SUCCESS' | 'FAILED' | 'GATE_BLOCKED' | 'NEEDS_REVIEW';
  artifacts: ArtifactRef[];
  gitRef?: GitRef2;
  /**
   * test-strategy 阶段粗筛声明的测试代码接入意图（两拍第一拍）：none=不产测试代码/不接 git（缺省语义：缺字段即 none，存量零破坏）；automation=意向产出自动化/E2E 测试代码，第二拍由 test-case 产出期以 gitRef 最终绑定。仅 test-strategy 阶段填写；与 gitRef 无 anyOf 联动（automation 不强制携带 gitRef，绑定点在其后 test-case stage-result）
   */
  testCodeIntent?: 'none' | 'automation';
  gateReport?: GateReport;
  failure?: Failure;
  metrics: Metrics;
}
/**
 * 任意产码阶段可选携带的代码引用（GitLab 分支 + commit；Claim Check：状态只存仓库引用、内容在 GitLab）。产码阶段包括 develop（被测代码）与 test-case（自动化/E2E 测试代码，独立测试仓）等——注意模板序中的 test 是执行阶段不产码，不由本引用承载；非产码阶段缺省不携带 gitRef。
 */
export interface GitRef2 {
  /**
   * git 仓库地址（与 clone 用同一串，SSH 或 HTTPS 形态）
   */
  repo: string;
  /**
   * 推送分支（robot 独立子分支，非受保护集成声明分支）
   */
  branch: string;
  /**
   * push 后回查的完整 commit SHA（小写 hex40；git rev-parse HEAD 归一化）
   */
  commitSha: string;
  /**
   * GitLab 上该 commit 的网页地址（可选：侧车不填，前端从 repo+sha 推导或配置注入）
   */
  webUrl?: string;
}
/**
 * 阶段 schema 定义文件（每个阶段给 AI 的结构化信息的 JSON Schema 定义；默认一套 + 负责人可覆盖，随模板快照锁定）
 */
export interface StageSchemaDefinition1 {
  id: string;
  stageId: string;
  /**
   * schema 定义名（如「架构 schema」）
   */
  name?: string;
  /**
   * JSON Schema 定义内容（定义该阶段给 AI 的结构化字段）
   */
  schemaContent: string;
  /**
   * 该阶段负责人用户名（C2：commit 作者/流转 author，邮箱=username@pkfare.com）
   */
  author?: string;
  version?: string;
}
/**
 * 测试结果报告（测试阶段的产物：通过/失败清单 + 覆盖率 + 成功/失败率统计）
 */
export interface TestResultReport {
  total: number;
  passed: number;
  failed: number;
  coverage: number;
  /**
   * 成功率（%）；100% 才算通过，除非阶段级放行开关
   */
  passRate: number;
  cases: {
    name: string;
    status: 'passed' | 'failed' | 'skipped';
    message?: string;
  }[];
}
/**
 * 契约#5 观测事件（span 树节点）
 */
export interface TraceEvent {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  /**
   * 事件族（ADR-012 D3）：trace=run 根节点 / lifecycle=run·stage·attempt 起止与重试 / step=每次 LLM 或工具调用返回 / decision=门禁·审批·暂停 / progress=心跳（seq 单调）；后 6 个为早期六类，保留为兼容别名，语义映射见文档
   */
  type:
    | 'trace'
    | 'lifecycle'
    | 'step'
    | 'decision'
    | 'progress'
    | 'stage-start'
    | 'stage-end'
    | 'gate'
    | 'human-gate'
    | 'tool-call'
    | 'back-to-spec';
  stageId?: string;
  /**
   * 项目/需求 ID（token 按人归因：stageId→阶段负责人→人）
   */
  projectId?: string;
  /**
   * 单次执行身份（project+stage+attempt 派生），workspace 隔离与事件归并的键（ADR-012 D2，3.3.0 起为可选，4.0.0 转必填）
   */
  runId?: string;
  /**
   * 该 stage 的第几次尝试，与 pipeline.json 的 StageAttempt.seq 对齐（ADR-012 D2）
   */
  attempt?: number;
  /**
   * 接管纪元：同一次 attempt 内每换一次执行体/会话接管 +1，0 表示首次（ADR-012 D2）
   */
  epoch?: number;
  /**
   * 事件在本次 run 内的单调序号，progress 心跳与 no-progress 判死共用（ADR-012 D5）
   */
  seq?: number;
  status?: string;
  /**
   * gate 事件生效档位（ADR-014 D1）：仅当档位非 standard 时出现，与 GateReport.gateMode 同源
   */
  gateMode?: 'strict' | 'standard' | 'relaxed' | 'audit-only';
  channel?: 'orchestration' | 'sidecar';
  /**
   * 本次执行选定的 Agent Profile 决议快照（profileId=agent+model 原子绑定；审计/成本归因按此定格，不二次解析）
   */
  agentProfile?: {
    profileId: string;
    agentId: string;
    modelId: string;
  };
  metrics?: {
    tokens?: number;
    durationMs?: number;
  };
  timestamp: string;
  /**
   * 本次执行体收到的运行中人工指令（ADR-015 P2 steer）：随生命周期事件进 trace，全程可审计
   */
  steerMessages?: {
    text: string;
    by: string;
    at: string;
  }[];
}
