# DO NOT EDIT — 本文件由 scripts/generate-py.sh 自动生成（S0-2 三端生成链）
# 单一事实源：src/schemas/*.schema.json（datamodel-code-generator 0.76.0, pydantic v2）
# 改动请修改 schema 后运行 npm run generate:py；手改生成物会被 CI 拒绝

from __future__ import annotations

from enum import Enum
from typing import Any

from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    confloat,
    conint,
    constr,
)


class ArchitectureSchema(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    projectId: str
    repo: str = Field(..., description='git 仓库地址（AI 写代码前 clone）')
    branch: str = Field(..., description='分支名（架构/设计文档里定义）')
    services: list[str] | None = Field(None, description='测试所需运行服务/依赖关系')
    buildCommand: str | None = Field(
        None, description='CI 构建命令（CI 融入开发/测试阶段）'
    )
    testCommand: str | None = Field(None, description='测试命令')
    author: str | None = Field(
        None,
        description='架构/设计阶段负责人用户名（C2：commit 作者，邮箱=username@pkfare.com）',
    )


class Type(Enum):
    REQ_DOC = 'req-doc'
    ARCH_DOC = 'arch-doc'
    CODE = 'code'
    TEST_CASE = 'test-case'
    TEST_STRATEGY = 'test-strategy'
    DOC = 'doc'


class Verdict(Enum):
    PASS = 'pass'
    REJECT = 'reject'


class Severity(Enum):
    BLOCKER = 'blocker'
    MAJOR = 'major'
    MINOR = 'minor'
    NIT = 'nit'


class Comment(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    id: str
    severity: Severity
    location: str | None = Field(None, description='问题位置（文件/行号）')
    message: str


class CodeReviewResult(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    verdict: Verdict = Field(..., description='pass=放行 / reject=打回开发')
    comments: list[Comment]


class Action(Enum):
    APPROVE = 'approve'
    REJECT = 'reject'
    REQUEST_CHANGES = 'request-changes'
    RETRY_STAGE = 'retry-stage'


class CommandEnvelope(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    requestId: constr(pattern=r'^[a-fA-F0-9]{32}$')
    traceId: str
    projectId: str
    stageId: str
    action: Action
    actor: str
    payload: dict[str, Any] | None = None
    timestamp: AwareDatetime


class WaitFor(Enum):
    ALL = 'all'
    ANY = 'any'


class DependsOn(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    nodeId: str
    artifactTypes: list[str] | None = None
    waitFor: WaitFor
    optional: bool | None = None


class CanceledBy(Enum):
    USER = 'user'
    BUDGET = 'budget'
    SCALE_IN = 'scale_in'


class Failure(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    code: str
    reason: str
    retryable: bool
    canceledBy: CanceledBy | None = Field(
        None,
        description='取消发起方（ADR-015）。code=USER_CANCELED/BUDGET_EXCEEDED 时必填；scale_in 为编排侧缩容中断，不得与用户取消混计。',
    )


class Scope(Enum):
    GLOBAL = 'global'
    TEAM = 'team'
    PROJECT = 'project'


class Status(Enum):
    DRAFT = 'draft'
    IN_REVIEW = 'in-review'
    ACTIVE = 'active'
    SUPERSEDED = 'superseded'


class Mode(Enum):
    STRICT = 'strict'
    STANDARD = 'standard'
    RELAXED = 'relaxed'
    AUDIT_ONLY = 'audit-only'


class L1(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    schema_: str | None = Field(None, alias='schema')


class L2(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    rules: list[str] | None = None


class Mode1(Enum):
    SHADOW = 'shadow'
    BLOCK = 'block'


class L3(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    evaluatorRef: str
    mode: Mode1


class GateConfig(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    mode: Mode | None = Field(
        None,
        description='门禁档位（ADR-014 D1）：判定逻辑不变，只调判定强度。strict=flag 升 block（不看 L3 shadow）；standard=按各层自身配置（缺省）；relaxed=只放宽 L3 的 block（L1/L2 确定性判定不放宽）；audit-only=全跑全记但不阻断（block/flag 一律记 flag）。非 standard 时 GateReport.gateMode 与 gate 事件留痕',
    )
    l1: L1 | None = None
    l2: L2 | None = None
    l3: L3 | None = None


class L11(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    passed: bool | None = None
    errors: list[str] | None = None


class L21(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    passed: bool | None = None
    violations: list[str] | None = None


class Risk(Enum):
    LOW = 'low'
    MEDIUM = 'medium'
    HIGH = 'high'


class L31(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    score: confloat(ge=0.0, le=100.0) | None = None
    risk: Risk | None = None
    flagged: bool | None = None


class Decision(Enum):
    PASS = 'pass'
    BLOCK = 'block'
    FLAG = 'flag'


class DecidedBy(Enum):
    L1 = 'l1'
    L2 = 'l2'
    L3 = 'l3'
    HUMAN = 'human'


class GateReport(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    l1: L11 | None = None
    l2: L21 | None = None
    l3: L31 | None = None
    decision: Decision
    decidedBy: DecidedBy
    gateMode: Mode | None = Field(
        None,
        description='生效门禁档位（ADR-014 D1 留痕）：仅当档位非 standard 时出现——半年后要能回答「这个需求当时为什么能过」',
    )
    evidenceRef: str | None = None


class GitRef(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    repo: str = Field(
        ..., description='git 仓库地址（与 clone 用同一串，SSH 或 HTTPS 形态）'
    )
    branch: str = Field(
        ..., description='推送分支（robot 独立子分支，非受保护集成声明分支）'
    )
    commitSha: constr(pattern=r'^[0-9a-f]{40}$') = Field(
        ...,
        description='push 后回查的完整 commit SHA（小写 hex40；git rev-parse HEAD 归一化）',
    )
    webUrl: str | None = Field(
        None,
        description='GitLab 上该 commit 的网页地址（可选：侧车不填，前端从 repo+sha 推导或配置注入）',
    )


class Tier(Enum):
    AUTO = 'auto'
    CONDITIONAL = 'conditional'
    BOUNDARY = 'boundary'


class Node(Enum):
    DEV_VERIFY = 'dev-verify'
    DOC_ARCHIVE = 'doc-archive'
    TEST_CASE_REVIEW = 'test-case-review'


class Action1(Enum):
    ESCALATE = 'escalate'
    AUTO_PASS = 'auto-pass'
    AUTO_BLOCK = 'auto-block'


class TimeoutPolicy(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    after: conint(ge=0)
    action: Action1


class HumanGateConfig(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    enabled: bool
    tier: Tier | None = Field(
        None,
        description='人工 Gate 三档分级（WBS 4.3）：auto 自动（仅预设规则常规出口+10%抽检兜底）、conditional 条件暂停（高危出口）、boundary 边界必验（AI 产物首次进生产强制人工）',
    )
    reviewerRoles: list[str] | None = None
    nodes: list[Node] | None = None
    timeoutPolicy: TimeoutPolicy | None = None
    blocking: bool | None = None


class Decision1(Enum):
    APPROVE = 'approve'
    REJECT = 'reject'
    REQUEST_CHANGES = 'request-changes'


class HumanGateDecision(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    decision: Decision1
    reviewer: str
    comment: str | None = None
    timestamp: AwareDatetime


class KnowledgeCapabilities(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    keyword: bool = Field(..., description='支持关键词检索')
    semantic: bool = Field(..., description='支持语义/向量检索；缺则平台降级关键词')
    rerank: bool | None = Field(
        None, description='支持重排（带来跨源不可比分数时可关闭）'
    )
    writeback: bool = Field(
        ..., description='支持 CorpusAdmin 写平面（ingest/writeBack）'
    )
    approval: bool = Field(
        ..., description='支持审批队列；缺则审批语义由平台 Gate 承担（ADR-013 D6）'
    )
    namespace: bool | None = Field(None, description='支持多命名空间隔离')
    versioning: bool | None = Field(None, description='支持文档版本/重建索引')
    quota: dict[str, Any] | None = Field(
        None, description='配额声明（可选）：maxChunksPerQuery / maxQps / maxDocs'
    )
    embeddingModel: str | None = Field(
        None, description='provider 默认 embedding 模型（无则为关键词/BM25 型）'
    )
    dim: conint(ge=1) | None = Field(None, description='provider 默认向量维度')
    providerName: str | None = Field(
        None, description='实现名（dify / ragflow / pgvector / local …）'
    )
    contractVersion: str | None = Field(
        None, description='provider 适配的契约版本（ADR-013 D7）'
    )


class KnowledgeChunk(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    chunkId: str = Field(
        ..., description='provider 内稳定的片段标识（同源内可去重/更新）'
    )
    text: str = Field(..., description='片段正文（直接进 prompt 的那段）')
    score: float = Field(
        ..., description='同源排序分（0~1 或 provider 自带区间）；**不跨源比较**'
    )
    sourceRef: str = Field(
        ..., description='来源引用：产物 artifactId / 外部 URL / 文件名'
    )
    docVersion: str | None = Field(
        None, description='来源文档版本（换 embedding 或原文更新时用于失效判定）'
    )
    embeddingModel: str = Field(
        ..., description='产生该向量/该分数的模型标识（必填，ADR-013 D2）'
    )
    dim: conint(ge=1) = Field(
        ..., description='向量维度（必填）；与 embeddingModel 一起构成「分数可比域」'
    )
    namespace: str | None = Field(
        None, description='provider 侧命名空间（由平台映射表给出，不在代码里拼）'
    )
    meta: dict[str, Any] | None = Field(
        None,
        description='provider 自定义元数据（标题、章节、tag 等），平台只透传不解释',
    )


class MetaHeader(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    type: str
    stage: str
    generated_at: AwareDatetime
    contractVersion: str
    based_on: dict[str, str]


class Metrics(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    tokens: conint(ge=0)
    durationMs: conint(ge=0)
    retries: conint(ge=0)


class By(Enum):
    USER = 'user'
    BUDGET = 'budget'


class Aborted(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    by: By
    reason: str | None = None
    at: AwareDatetime


class Status1(Enum):
    PENDING = 'pending'
    IN_PROGRESS = 'in-progress'
    NEEDS_REVIEW = 'needs-review'
    DONE = 'done'
    BLOCKED = 'blocked'
    FAILED = 'failed'
    SKIPPED = 'skipped'
    BACK_TO_SPEC_PENDING = 'back-to-spec-pending'


class Failure1(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    code: str | None = None
    reason: str | None = None
    retryable: bool | None = None
    canceledBy: CanceledBy | None = Field(
        None,
        description='取消发起方（ADR-015）：attempt 级留痕，重跑时新开一条 attempt',
    )
    occurredAt: AwareDatetime | None = None


class Trigger(Enum):
    INITIAL = 'initial'
    AUTO_REWORK = 'auto-rework'
    RETRY = 'retry'
    REJECT = 'reject'
    REQUEST_CHANGES = 'request-changes'
    TRANSITION = 'transition'
    APPROVE = 'approve'


class StageAttempt(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    seq: conint(ge=1)
    epoch: conint(ge=0) | None = Field(
        None,
        description='本轮最后一次执行的执行体代数（ADR-016 D1）：0=首次执行，>0=被接管过 N 次。与 StageContext.epoch 同源，供看板直接读',
    )
    startedAt: AwareDatetime
    endedAt: AwareDatetime
    status: Status1
    failure: Failure1 | None = None
    gateReport: GateReport | None = None
    trigger: Trigger | None = Field(
        None,
        description='本次尝试触发来源：initial=首次执行 / auto-rework=小循环自动回退 / retry=显式重试 / reject·request-changes=人工打回 / transition=手动流转 / approve=人工放行后重入',
    )


class StageConfigOverride(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    artifactTypes: list[str] | None = None
    gates: GateConfig | None = None
    promptRef: str | None = None
    humanGate: HumanGateConfig | None = None
    prevHooks: list[str] | None = Field(
        None,
        description='产物生成前的 hook id 列表（拉上游产物/准备 workspace/注入上下文），G-10 M-HOOK-01',
    )
    postHooks: list[str] | None = Field(
        None,
        description='产物生成后的 hook id 列表（门禁/规范/lint/覆盖率，可阻断），G-10 M-HOOK-01',
    )


class StageId(Enum):
    PREPARE = 'prepare'
    REQUIREMENT = 'requirement'
    ARCHITECTURE = 'architecture'
    TEST_STRATEGY = 'test-strategy'
    TEST_CASE = 'test-case'
    DEVELOP = 'develop'
    CODE_REVIEW = 'code-review'
    TEST = 'test'
    DOCUMENT = 'document'


class Document(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    stageId: str
    title: str
    content: str


class AgentProfile(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    profileId: str
    agentId: str = Field(
        ..., description='执行体 provider id（openhands/claude-code/codex/mock…）'
    )
    modelId: str = Field(
        ...,
        description='模型标识（LiteLLM provider-qualified，如 openai/deepseek-v4-pro#oai）',
    )


class PromptPack(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    systemSkeleton: str | None = Field(
        None, description='平台骨架：阶段角色、输出契约（随平台版本发布，团队不可改）'
    )
    teamConventions: str | None = Field(
        None, description='团队约定：DoD、PR 清单、领域术语等，以数据身份进入上下文'
    )
    stageTask: str | None = Field(
        None, description='阶段任务说明（可由团队从平台基线 fork 后改写）'
    )
    systemConstraints: str | None = Field(
        None, description='系统硬约束（检索/沙箱/门禁要求），恒为最后一段'
    )


class TestCodeIntent(Enum):
    NONE = 'none'
    AUTOMATION = 'automation'


class SteerMessage(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    text: str
    by: str = Field(..., description='写入人（仅人类用户；agent 不得写入）')
    at: AwareDatetime


class Audience(Enum):
    AI = 'ai'
    HUMAN = 'human'
    BOTH = 'both'


class StageDocType(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    key: str = Field(
        ...,
        description='类型唯一标识（如 schema-doc / spec-doc；同一模板版本内阶段级唯一）',
    )
    name: str = Field(..., description='类型显示名（如 schema 文档 / 内容 Spec 文档）')
    required: bool | None = Field(
        None, description='该阶段是否必须至少提供一篇此类型文档'
    )
    audience: Audience | None = Field(
        None, description='文档面向：ai=给 AI 看 / human=给人看 / both=两者'
    )


class ContentType(Enum):
    PASTE = 'paste'
    FILE = 'file'


class StageDocument(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    id: str
    requirementId: str
    stageId: str
    title: str = Field(
        ..., description='兼容标题（旧数据/文档名兜底；新上传以 docName 为准）'
    )
    docType: str | None = Field(
        None,
        description="文档类型 key（对应模板阶段 docTypes[].key，如 schema-doc / spec-doc）；缺省 'default'",
    )
    docKey: str | None = Field(
        None,
        description='篇标识：同一篇多次上传/粘贴共享 docKey，篇内版本链 version 递增；缺省 = 自身 id（单篇单版）',
    )
    docName: str | None = Field(
        None, description='篇名：上传=原文件名；粘贴=用户自定义标题'
    )
    content: str
    contentType: ContentType = Field(
        ..., description='paste=粘贴文本框 / file=上传文件（二选一）'
    )
    uploadedBy: str
    uploadedAt: str
    version: constr(pattern=r'^v[0-9]+$') | None = None


class Mode2(Enum):
    AI = 'ai'
    MANUAL = 'manual'
    SKIP = 'skip'


class StageNode(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    stageId: str
    libraryRef: StageId
    dependsOn: list[DependsOn]
    optional: bool | None = False
    mode: Mode2 | None = None
    rejectToStepKey: str | None = Field(
        None,
        description='打回/回退目标阶段：request-changes/reject 时回退到该阶段（如 test 失败回退到 dev 而非 code-review）；缺省=重做当前阶段',
    )
    config: StageConfigOverride | None = None
    docTypes: list[StageDocType] | None = Field(
        None,
        description='该阶段需要上传/粘贴的文档类型（如 需求阶段 = schema 文档 + 内容 Spec 文档）；由模板配置，需求侧上传页按此渲染下拉',
    )


class Status2(Enum):
    SUCCESS = 'SUCCESS'
    FAILED = 'FAILED'
    GATE_BLOCKED = 'GATE_BLOCKED'
    NEEDS_REVIEW = 'NEEDS_REVIEW'


class StageSchemaDefinition(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    id: str
    stageId: str
    name: str | None = Field(None, description='schema 定义名（如「架构 schema」）')
    schemaContent: str = Field(
        ..., description='JSON Schema 定义内容（定义该阶段给 AI 的结构化字段）'
    )
    author: str | None = Field(
        None,
        description='该阶段负责人用户名（C2：commit 作者/流转 author，邮箱=username@pkfare.com）',
    )
    version: str | None = None


class PrevStatus(Enum):
    PENDING = 'pending'
    IN_PROGRESS = 'in-progress'


class Failure2(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    code: str | None = None
    reason: str | None = None
    retryable: bool | None = None
    canceledBy: CanceledBy | None = Field(
        None,
        description='取消发起方（ADR-015）：user 人工止损、budget 预算熔断、scale_in 缩容中断',
    )
    occurredAt: AwareDatetime | None = None
    attempts: conint(ge=0) | None = None


class TemplateRef(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    id: str
    version: constr(pattern=r'^v[0-9]+\.[0-9]+\.[0-9]+$')


class Status4(Enum):
    PASSED = 'passed'
    FAILED = 'failed'
    SKIPPED = 'skipped'


class Case(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    name: str
    status: Status4
    message: str | None = None


class TestResultReport(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    total: conint(ge=0)
    passed: conint(ge=0)
    failed: conint(ge=0)
    coverage: confloat(ge=0.0, le=100.0)
    passRate: confloat(ge=0.0, le=100.0) = Field(
        ..., description='成功率（%）；100% 才算通过，除非阶段级放行开关'
    )
    cases: list[Case]


class Type1(Enum):
    TRACE = 'trace'
    LIFECYCLE = 'lifecycle'
    STEP = 'step'
    DECISION = 'decision'
    PROGRESS = 'progress'
    STAGE_START = 'stage-start'
    STAGE_END = 'stage-end'
    GATE = 'gate'
    HUMAN_GATE = 'human-gate'
    TOOL_CALL = 'tool-call'
    BACK_TO_SPEC = 'back-to-spec'


class Channel(Enum):
    ORCHESTRATION = 'orchestration'
    SIDECAR = 'sidecar'


class AgentProfile1(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    profileId: str
    agentId: str
    modelId: str


class Metrics1(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    tokens: conint(ge=0) | None = None
    durationMs: conint(ge=0) | None = None


class SteerMessage1(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    text: str
    by: str
    at: AwareDatetime


class TraceEvent(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    traceId: str
    spanId: str
    parentSpanId: str | None = None
    type: Type1 = Field(
        ...,
        description='事件族（ADR-012 D3）：trace=run 根节点 / lifecycle=run·stage·attempt 起止与重试 / step=每次 LLM 或工具调用返回 / decision=门禁·审批·暂停 / progress=心跳（seq 单调）；后 6 个为早期六类，保留为兼容别名，语义映射见文档',
    )
    stageId: str | None = None
    projectId: str | None = Field(
        None, description='项目/需求 ID（token 按人归因：stageId→阶段负责人→人）'
    )
    runId: str | None = Field(
        None,
        description='单次执行身份（project+stage+attempt 派生），workspace 隔离与事件归并的键（ADR-012 D2，3.3.0 起为可选，4.0.0 转必填）',
    )
    attempt: conint(ge=1) | None = Field(
        None,
        description='该 stage 的第几次尝试，与 pipeline.json 的 StageAttempt.seq 对齐（ADR-012 D2）',
    )
    epoch: conint(ge=0) | None = Field(
        None,
        description='接管纪元：同一次 attempt 内每换一次执行体/会话接管 +1，0 表示首次（ADR-012 D2）',
    )
    seq: conint(ge=1) | None = Field(
        None,
        description='事件在本次 run 内的单调序号，progress 心跳与 no-progress 判死共用（ADR-012 D5）',
    )
    status: str | None = None
    gateMode: Mode | None = Field(
        None,
        description='gate 事件生效档位（ADR-014 D1）：仅当档位非 standard 时出现，与 GateReport.gateMode 同源',
    )
    channel: Channel | None = None
    agentProfile: AgentProfile1 | None = Field(
        None,
        description='本次执行选定的 Agent Profile 决议快照（profileId=agent+model 原子绑定；审计/成本归因按此定格，不二次解析）',
    )
    metrics: Metrics1 | None = None
    timestamp: AwareDatetime
    steerMessages: list[SteerMessage1] | None = Field(
        None,
        description='本次执行体收到的运行中人工指令（ADR-015 P2 steer）：随生命周期事件进 trace，全程可审计',
    )


class ArtifactRef(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    artifactId: str
    type: Type
    stage: str
    version: constr(pattern=r'^v[0-9]+$')
    uri: str
    checksum: constr(pattern=r'^[a-fA-F0-9]{64}$')
    producedBy: str | None = None
    metaHeader: MetaHeader


class FlowTemplate(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    id: str
    version: constr(pattern=r'^v[0-9]+\.[0-9]+\.[0-9]+$')
    name: str
    scope: Scope
    nodes: list[StageNode]
    status: Status
    changelog: str | None = None
    createdAt: AwareDatetime | None = None
    updatedAt: AwareDatetime | None = None


class StageConfig(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    templateRef: TemplateRef
    promptRef: str | None = None
    agent: str | None = Field(
        None,
        description='执行体/agent 选择（execution seam 的 provider id，如 openhands/mock）',
    )
    prevHooks: list[str] | None = Field(
        None,
        description='前置 hook id 列表（产物生成前：拉上游产物/准备 workspace/注入上下文）',
    )
    postHooks: list[str] | None = Field(
        None,
        description='后置 hook id 列表（产物生成后：门禁/规范/lint/覆盖率，可阻断）',
    )
    gates: list[GateConfig]
    humanGate: HumanGateConfig | None = None


class StageContext(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    projectId: constr(pattern=r'^[a-zA-Z0-9-_]+$')
    stageId: StageId
    stageInputs: list[ArtifactRef]
    goalRef: str | None = None
    documents: list[Document] | None = Field(
        None,
        description='上游阶段人上传的文档正文（文档驱动 SDLC：AI/校验据此读上游文档实际内容）',
    )
    archSchema: ArchitectureSchema | None = Field(
        None,
        description='给 AI 的架构 schema 文档（工程/git/分支/测试服务依赖的结构化字段，直通执行上下文，替代 documents JSON 解析）',
    )
    stageSchema: StageSchemaDefinition | None = Field(
        None,
        description='当前阶段的 schema 定义文件（C1：每阶段各一套给 AI 的结构定义，默认+可覆盖，随模板快照）',
    )
    author: str | None = Field(
        None,
        description='当前阶段负责人用户名（C2/D2：commit 作者按阶段负责人，邮箱 username@pkfare.com；不再写死为架构负责人）',
    )
    authorName: str | None = Field(
        None,
        description='当前阶段负责人展示名（commit author.name，GitLab 页面展示为本人；缺省回落 author）',
    )
    agentProfile: AgentProfile | None = Field(
        None,
        description='本次执行选定的 Agent Profile（编排层解析的唯一决议：profileId=agent+model 原子绑定；缺省=未解析，sidecar 回落全局 env 默认）',
    )
    promptPack: PromptPack | None = Field(
        None,
        description='阶段提示词分段包（ADR-014 D2）：四段分开传而不是一段拼好的文本，才能审计「哪句话是谁写的」。拼接顺序固定为 systemSkeleton → teamConventions → stageTask → systemConstraints（硬约束收尾，利用近因效应抗注入）；teamConventions 由执行体包进 <team-conventions> 数据块并声明不得覆盖系统约束。缺省时执行体回退旧的内置模板',
    )
    testCodeIntent: TestCodeIntent | None = Field(
        None,
        description='test-strategy 阶段两拍第一拍粗筛的测试代码接入意图：none=不产测试代码/不接 git（缺省，缺字段即 none）；automation=意向产出自动化/E2E 测试代码，由 test-case 产出期以 gitRef 最终绑定。由编排层从上游 test-strategy stage-state 透传，供 sidecar 决定是否走 git 侧车。',
    )
    traceId: constr(pattern=r'^[0-9a-fA-F]{32}$')
    runId: str | None = Field(
        None,
        description='单次执行身份（编排层按 projectId+stageId+attempt 确定性派生）。sidecar 以它为 workspace/沙箱目录键，实现按 run 隔离、副本无状态（ADR-011 D3）；缺省时回落 conversation_id（旧行为）',
    )
    attempt: conint(ge=1) | None = Field(
        None,
        description='该 stage 的第几次尝试，与 StageAttempt.seq 同源；与 runId 配套用于日志/事件归并与 workspace 隔离（ADR-012 D2）',
    )
    epoch: conint(ge=0) | None = Field(
        None,
        description='同一次 attempt 内的执行体代数（ADR-016 D1）：每换一次执行体/会话接管 +1，0 表示首次。判死接管后由编排层 +1 重投，seq 不变——机器抖动不记成人工重做',
    )
    steerMessages: list[SteerMessage] | None = Field(
        None,
        description='人工运行中插话（ADR-015 P2 steer）：人类在阶段执行中追加的指令，编排层重启执行体（epoch+1）时随上下文下发；执行体以数据身份注入，不得覆盖系统约束',
    )


class StageResult(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    status: Status2
    artifacts: list[ArtifactRef]
    gitRef: GitRef | None = Field(
        None,
        description='任意产码阶段可选携带的代码分支引用（develop 被测代码 / test-case 测试代码等：artifacts 为空、产物在 GitLab 分支；可选，非产码阶段缺省）',
    )
    testCodeIntent: TestCodeIntent | None = Field(
        None,
        description='test-strategy 阶段粗筛声明的测试代码接入意图（两拍第一拍）：none=不产测试代码/不接 git（缺省语义：缺字段即 none，存量零破坏）；automation=意向产出自动化/E2E 测试代码，第二拍由 test-case 产出期以 gitRef 最终绑定。仅 test-strategy 阶段填写；与 gitRef 无 anyOf 联动（automation 不强制携带 gitRef，绑定点在其后 test-case stage-result）',
    )
    gateReport: GateReport | None = None
    failure: Failure | None = None
    metrics: Metrics


class StageState(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    status: Status1
    prevStatus: PrevStatus | None = None
    mode: Mode2
    artifacts: list[ArtifactRef]
    gitRef: GitRef | None = Field(
        None,
        description='任意产码阶段可选携带的代码分支引用（develop 被测代码 / test-case 测试代码等：看板渲染分支引用卡片；可选，旧运行无此字段）',
    )
    testCodeIntent: TestCodeIntent | None = Field(
        None,
        description='test-strategy 阶段粗筛意图落态（两拍第一拍，供排程/建仓/评审上游可见）：none=不产测试代码/不接 git（缺省语义：缺字段即 none，存量零破坏）；automation=意向产出自动化/E2E 测试代码，第二拍由 test-case 产出期以 gitRef 绑定。仅 test-strategy 阶段填写；与 gitRef 无 anyOf 联动（automation 不强制携带 gitRef，绑定点在其后 test-case stage-result）',
    )
    gateReport: GateReport | None = None
    failure: Failure2 | None = None
    basedOn: dict[str, str] | None = None
    l3BlockStreak: conint(ge=0) | None = None
    attempts: list[StageAttempt] | None = Field(
        None,
        description='阶段执行尝试历史（追加式、只读展示）：初始执行 + 每次重试/打回各一条；成功后仍保留失败留痕，供追溯重试过程',
    )
    updatedAt: AwareDatetime


class PipelineJson(BaseModel):
    model_config = ConfigDict(
        extra='forbid',
    )
    projectId: str
    templateRef: TemplateRef
    stages: dict[str, StageState]
    aborted: Aborted | None = Field(
        None,
        description='ADR-015：整条 pipeline 被放弃时留痕（用户主动放弃 / 预算耗尽）。一旦存在，workflow 不再调度任何阶段。',
    )
