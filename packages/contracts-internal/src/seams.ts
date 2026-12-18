/**
 * @dlc/contracts-internal — 编排层内部接缝（服务接口）冻结 v1
 *
 * 定位：这是 5 个编排模块（M-ORC-01~05）+ 观测横切（M-XCUT-01）+ 工具层接入（M-TOOL-01）
 *       + 质量档案（M-QA-01，WBS 4.4）之间的**内部服务接口契约**，与 @dlc/contracts 的
 *       **数据契约**（20 schema + 生成类型）是两个面：
 *         - @dlc/contracts            = 数据契约（跨语言边界：TS↔Python、L1 ajv 校验）
 *         - @dlc/contracts-internal   = 服务接缝（纯 TS 类型，仅供编排层模块间依赖注入）
 *
 * 组合模型（依赖倒置，保证 P1~P7 并行开发互不读实现）：
 *   1. 每个 orc-* 包只 import @dlc/contracts（数据）+ @dlc/contracts-internal（本接口），
 *      绝不 import 其他 orc-* 包的实现（AT-1 依赖边界强制）。
 *   2. 各模块通过构造器注入接收其依赖的**接口实例**（TypeScript 结构化类型），
 *      单测用内存 mock 实现接口即可，无需等待其他模块。
 *   3. 物理组合（把真实实现接线到一起）在集成阶段由组合根（@dlc/api / @dlc/worker）完成。
 *
 * 依赖方向（ADR-002/003/004/005，单向无环）：
 *   M-ORC-01(orc-flow) ──注入──▶ GateChain(02) / HITLOrchestrator(03) / ArtifactStore(04)
 *        │                        / ConfigService(05) / ToolExecutor(TOOL) / Observability(XCUT)
 *        │                        / QualityArchive(M-QA-01，旁路：BHS+成败记录+双周汇总)
 *   M-ORC-02(orc-gate) ──注入──▶ ArtifactStore(04) / Observability(XCUT)
 *   M-ORC-03(orc-human) ──注入──▶ ArtifactStore(04) / Observability(XCUT)
 *   M-ORC-04(orc-artifact) / M-ORC-05(orc-config) / M-XCUT-01(observability) = 叶子，无编排内依赖
 *   M-QA-01(quality-archive) = 叶子，无编排内依赖；学习对象是规则不是 AI 自身（L2 轻量版）
 *
 * 命名约定：接口 = 模块职责名；运行时消息类型（补 schema 缺口）= 显式 interface。
 */

import type {
  ArtifactRef,
  FlowTemplate,
  GateReport,
  HumanGateDecision,
  StageConfig,
  StageContext,
  StageNode,
  StageResult,
  TemplateRef,
  TraceEvent,
} from '@dlc/contracts';

// ===========================================================================
// M-ORC-01 流程引擎核心（跑）—— 被应用层组合根（@dlc/api / @dlc/worker）调用
// 接口清单：startWorkflow(I-08) / handleRetrySignal(I-07) / handleDecision(I-06) / applyPauseCommand(I-09)
// ===========================================================================

export interface StartWorkflowRequest {
  projectId: string;
}

export interface StartWorkflowResult {
  /** Temporal WorkflowId（= {namespace}:{projectId}） */
  workflowId: string;
  /** true = 二次触发被 REJECT_DUPLICATE 拒绝，返回原 handle（防双跑） */
  alreadyRunning: boolean;
}

/** 重跑信号（I-07）：门禁打回 / 人工 request-changes 后的显式重执行入口 */
export interface RetryStageSignal {
  requestId: string;
  projectId: string;
  stageId: string;
  /** 打回原因，重执行时作为改进输入（F-403） */
  reason?: string;
}

/** 审批决策提交（I-06）：HumanGateDecision 包装为自包含命令，requestId 幂等 */
export interface SubmitDecisionInput {
  requestId: string;
  projectId: string;
  stageId: string;
  decision: HumanGateDecision;
}

/** 干预命令（I-09）：观测侧唯一反向控制（熔断/成本暂停），必须经 01 状态守卫 */
export interface PauseCommand {
  projectId: string;
  stageId: string;
  action: 'pause' | 'resume';
  reason?: string;
}

/** 手动流转（门控调度，阶段 2）：manual 阶段人上传文档后触发流转（校验→done→推进下游） */
export interface TransitionStageInput {
  requestId: string;
  projectId: string;
  stageId: string;
}

export interface FlowEngine {
  /** 启动/实例化流程工作流（显式 REJECT_DUPLICATE 防双跑） */
  start(req: StartWorkflowRequest): Promise<StartWorkflowResult>;
  /** 重跑某阶段（Signal 异步） */
  retryStage(signal: RetryStageSignal): Promise<void>;
  /** 提交人工决策（Update 同步确认） */
  submitDecision(input: SubmitDecisionInput): Promise<void>;
  /** 手动流转 manual 阶段（门控调度：上传文档后点流转 → 校验 → done → 推进） */
  transitionStage(input: TransitionStageInput): Promise<void>;
  /** 应用暂停/恢复命令（唯一反向控制） */
  applyPause(cmd: PauseCommand): Promise<void>;
  /**
   * 取消单个阶段（ADR-015 人止损）：在飞 activity 被取消，阶段落 failed + USER_CANCELED，
   * 下游保持 pending 等人决定「重试」还是「放弃整条」。幂等：终态阶段为 no-op。
   */
  cancelStage(cmd: CancelStageCommand): Promise<void>;
  /**
   * 放弃整条 pipeline（ADR-015）：在飞 activity 取消，未终态阶段收口，PipelineJson.aborted 留痕，
   * workflow 退出终态、不再接受调度。
   */
  abortPipeline(cmd: AbortPipelineCommand): Promise<void>;
  /**
   * 运行中人工插话（ADR-015 P2 steer）：仅人类可写入。在飞执行体被取消并以 epoch+1 重投，
   * 累计的 steerMessages 随 StageContext 下发；不改变阶段状态机（最终仍由结果落态）。
   * 可选：内存引擎（本地/测试路径）未实现时 API 返回 501。
   */
  steerStage?(cmd: SteerStageCommand): Promise<void>;
}

/** 取消发起方：user 人工止损 / budget 预算熔断 / scale_in 编排侧缩容（不得与用户取消混计） */
export type CancelActor = 'user' | 'budget' | 'scale_in';

/** 阶段级取消命令（ADR-015 P0） */
export interface CancelStageCommand {
  requestId: string;
  projectId: string;
  stageId: string;
  /** 缺省 user（人工止损）；budget 由预算熔断器发起 */
  by?: CancelActor;
  reason?: string;
}

/** 运行中人工插话命令（ADR-015 P2 steer；by 必须是人类用户名） */
export interface SteerStageCommand {
  requestId: string;
  projectId: string;
  stageId: string;
  /** 插话正文（纯文本，长度上限由 API 校验）；随 StageContext.steerMessages 下发 */
  text: string;
  /** 写入人（人类用户名；API 从登录态取，禁止调用方伪造 agent 身份） */
  by: string;
}

/** 整条放弃命令（ADR-015 P0） */
export interface AbortPipelineCommand {
  requestId: string;
  projectId: string;
  by: 'user' | 'budget';
  reason?: string;
}

// ===========================================================================
// M-ORC-02 门禁编排（拦·机器）—— 责任链 L1→L2→L3 短路，GateReport 唯一汇聚点
// 接口清单：GateChain.run(I-10) / driftCheck(I-13)
// ===========================================================================

export interface GateChainInput {
  projectId: string;
  stageId: string;
  /** 本阶段门禁配置（L1/L2/L3），来自 StageConfig.gates 合并结果 */
  stageConfig: StageConfig;
  /** 阶段输入上下文（含上游产物引用，供 based_on 漂移检测对齐） */
  stageContext: StageContext;
  /** 本阶段待检查产物 */
  artifacts: ArtifactRef[];
  traceId: string;
}

export interface DriftCheckInput {
  projectId: string;
  stageId: string;
  /** 产物头部登记的输入版本快照（based_on） */
  basedOn: Record<string, string>;
  /** 上游当前最新版本（由编排层从产物库/状态查询后传入） */
  upstreamLatest: Record<string, string>;
}

export interface DriftCheckResult {
  stale: boolean;
  /** 落后的键列表（如 ['req_rev']，落后于上游最新版本） */
  staleKeys: string[];
}

export interface GateChain {
  /** 门禁责任链 L1→L2→L3：短路（L1/L2 不过不跑 L3），返回 GateReport（decision/decidedBy/evidenceRef） */
  run(input: GateChainInput): Promise<GateReport>;
  /** based_on 漂移检测（L2/编排层阻断，发现 stale 不允许进入下游） */
  driftCheck(input: DriftCheckInput): Promise<DriftCheckResult>;
}

// ===========================================================================
// M-ORC-03 人工把关编排（拦·人）—— 阶段级 humanGate 挂起请求
// 接口清单：HITLOrchestrator.requestHumanGate(I-12)
// 注意：决策的**状态转移执行**归 M-ORC-01（ADR-003），03 只出请求/解释，不写 StageState
// ===========================================================================

/** 人工把关运行时请求（补 schema 缺口：stage/artifact 实例数据 + config 派生） */
export interface HumanGateRequest {
  projectId: string;
  stageId: string;
  artifactId: string;
  reviewerRoles: string[];
  /** 为什么需要人工确认 */
  reason: string;
  timeoutPolicy: {
    after: number;
    action: 'escalate' | 'auto-pass' | 'auto-block';
  };
  /** 阻断式（打回循环）vs 非阻断式（仅标记）。默认按节点语义（用例 review=true） */
  blocking: boolean;
}

export interface HITLOrchestrator {
  /** 发起阶段级人工把关挂起（Temporal Signal/Update 零资源挂起；pipeline.json 记 needs-review+prevStatus） */
  requestHumanGate(req: HumanGateRequest): Promise<void>;
}

// ===========================================================================
// M-ORC-04 产物契约库（存）—— Claim Check + 版本化血缘 + checksum 幂等覆盖写
// 接口清单：ArtifactStore.put/resolve/head/delete(I-14/15)
// ===========================================================================

export interface ArtifactPutInput {
  /** 要写入的产物引用（含 uri/checksum/metaHeader/based_on 血缘） */
  ref: ArtifactRef;
  /** 产物内容（文本或字节）；内容与 checksum 一致 → 幂等不重写，变化 → version+1 更新 checksum */
  content: string | Uint8Array;
}

export interface ArtifactResolveResult {
  content: string;
  checksum: string;
}

export interface ArtifactHeadResult {
  exists: boolean;
  checksum?: string;
  version?: string;
}

export interface ArtifactStore {
  /** 幂等覆盖写（活动级 at-least-once 配套）：checksum 一致不重写，变化则版本递增 */
  put(input: ArtifactPutInput): Promise<ArtifactRef>;
  /** 按引用取回内容 */
  resolve(ref: ArtifactRef): Promise<ArtifactResolveResult>;
  /** 只查元数据（exists/checksum/version），不取内容 */
  head(ref: ArtifactRef): Promise<ArtifactHeadResult>;
  delete(ref: ArtifactRef): Promise<void>;
}

// ===========================================================================
// M-ORC-05 配置管理（配）—— 三层合并 + 快照锁定 + F-1005 校验 + F-1004 发布
// 接口清单：ConfigService.mergeAndLock(I-16) / validate(I-17) / publish(I-18) / resolveStageConfig(I-19)
// ===========================================================================

/** 项目实例配置快照（三层合并后锁定，运行期零漂移，F-1004） */
export interface ProjectTemplateSnapshot {
  projectId: string;
  templateRef: TemplateRef;
  /** 合并后的 DAG 节点（阶段集合 + 依赖边 + mode/optional） */
  nodes: StageNode[];
  /** 每 stageId 合并后的 StageConfig（门禁只严不松 F-1002；提示词/产物就近覆盖 F-1003） */
  stageConfigs: Record<string, StageConfig>;
}

export interface MergeAndLockInput {
  projectId: string;
  /** 引用的模板版本（三元组 id+version），锁定后运行期零漂移 */
  templateRef: TemplateRef;
  /** 项目级微调覆盖（仅可选阶段启停 + 轻量参数；门禁只严不松） */
  projectOverrides?: Partial<FlowTemplate>;
}

export interface ValidationResult {
  valid: boolean;
  /** 结构化错误清单（哪条边/哪个节点不合法，F-1005） */
  errors: string[];
}

export interface PublishResult {
  ok: boolean;
  /** 发布后的版本号（draft→in-review→active） */
  version: string;
}

export interface ResolveStageConfigInput {
  snapshot: ProjectTemplateSnapshot;
  stageId: string;
}

export interface ConfigService {
  /** 三层合并（project>team>global，门禁只严不松）+ 生成项目实例配置快照并锁定模板版本 */
  mergeAndLock(input: MergeAndLockInput): Promise<ProjectTemplateSnapshot>;
  /** F-1005 流程模板校验（无环/依赖合法/阶段齐备/连通），不过不允许发布 */
  validate(template: FlowTemplate): Promise<ValidationResult>;
  /** F-1004 版本化发布（draft→in-review→active；旧版本 superseded） */
  publish(template: FlowTemplate): Promise<PublishResult>;
  /** 从快照解析某 stageId 的合并后 StageConfig（下发到执行单元） */
  resolveStageConfig(input: ResolveStageConfigInput): Promise<StageConfig>;
}

// ===========================================================================
// M-XCUT-01 观测监控与安全（横切）—— span 树 + OTLP→Langfuse + 事件 Claim Check
// 接口清单：emitTraceEvent(I-29)；BHS/成本/熔断为本包内部实现，不在接缝暴露
// ===========================================================================

/** 观测摘要（入 StageState/Workflow 状态，替代全量事件数组防膨胀，契约#5 Claim Check） */
export interface TraceSummary {
  eventCounts: {
    stage: number;
    gate: number;
    humanGate: number;
    toolCall: number;
  };
  /** 外部 trace 存储引用（JSONL 文件 / Langfuse trace id） */
  traceStoreRef?: string;
}

export interface Observability {
  /** 上报单个 TraceEvent（span 树节点；异步旁路，不阻塞主流程） */
  emit(event: TraceEvent): Promise<void>;
  /** 批量上报（Activity 后置实际 OTLP 上报用） */
  emitBatch(events: TraceEvent[]): Promise<void>;
  /** 计算某 traceId 的观测摘要（事件计数 + traceStoreRef） */
  summarize(traceId: string): Promise<TraceSummary>;
  /** 冲刷缓冲（进程退出前调用，防事件丢） */
  flush(): Promise<void>;
}

// ===========================================================================
// M-TOOL-01 工具层接入（执行体预设）—— 边车 HTTP 客户端（编排层侧）
// 接口清单：executeStage(I-20) / health(I-22)
// 注意：边车服务端（Python）另见 packages/sidecar；本接口是编排层调用边车的 TS 客户端契约
// ===========================================================================

export interface ToolHealth {
  ok: boolean;
  /** 边车声明的 modelTemplate（用于 health 断言，防止模型连接漂移） */
  modelTemplate?: string;
  version?: string;
}

export interface ToolExecutor {
  /**
   * 执行一个阶段 = 一次边车 Conversation run（POST /v1/stages/run）。
   *
   * `opts.signal`（ADR-015 P0）：activity 的取消信号，实现方应把它透传给底层 HTTP 请求，
   * 这样取消能真正中断在飞的调用（而不是等 30 分钟超时）。不实现也不影响正确性，只是取消变慢。
   */
  executeStage(
    ctx: StageContext,
    cfg: StageConfig,
    opts?: { signal?: AbortSignal },
  ): Promise<StageResult>;
  /** 边车健康检查（GET /v1/health，含 modelTemplate 断言） */
  health(): Promise<ToolHealth>;
  /**
   * ADR-015 P0 旁路止损：让边车停掉该阶段在飞的执行体（POST /v1/stages/{id}/cancel）。
   *
   * 为什么是可选方法：这是「取消已经发生之后」的补偿动作，不是执行主路径。缺省实现（不提供）
   * 只意味着远端会继续跑到自然结束，不影响阶段落态——落态由 workflow 决定。
   * 实现方必须是 best-effort：抛错不能影响取消流程本身。
   */
  cancelStage?(ctx: StageContext): Promise<void>;
}

// ===========================================================================
// M-QA-01 质量档案 —— 产物质量档案（BHS+成败记录）+ 轻量学习闭环（双周汇总）输入；
// 学习对象是规则不是 AI 自身（L2 轻量版，WBS 4.4）
// 接口清单：recordArtifactQuality（append-only，旁路）/ summarizeSince（双周汇总）
// 注意：本接缝是**旁路**（append-only，失败不阻断主流程，与 audit()/emit() 同风格）；
//       BHS 由调用方算好传入（bhsScore 可选），完整公式对齐 observability/computeBhsFromEvents
// ===========================================================================

/** 单条产物质量记录（append-only；阶段终态时由编排层写入） */
export interface ArtifactQualityEntry {
  projectId: string;
  stageId: string;
  artifactId: string;
  traceId: string;
  /** 阶段终态：done=成功 / blocked=门禁拦截 / failed=执行失败 */
  outcome: 'done' | 'blocked' | 'failed';
  /** BHS 行为健康分 0-100（调用方算好传入；可选） */
  bhsScore?: number;
  failureCode?: string;
  reason?: string;
  tokens?: number;
  retries?: number;
  timestamp: string;
}

/** 单阶段质量聚合（双周汇总的最小单元） */
export interface StageQualityAggregate {
  done: number;
  blocked: number;
  failed: number;
  avgBhs?: number;
}

/** 质量汇总（学习闭环输入：双周汇总 → 人工批准 → 改规则/提示词） */
export interface QualitySummary {
  since: string;
  byStage: Record<string, StageQualityAggregate>;
  totalSamples: number;
  avgBhs?: number;
  /** 优化建议候选（学习闭环输入：双周汇总→人工批准→改规则/提示词） */
  suggestions: string[];
}

export interface QualityArchive {
  /** 记录一次产物质量（BHS + 成败记录）；append-only，旁路失败不阻断主流程 */
  recordArtifactQuality(entry: ArtifactQualityEntry): Promise<void>;
  /** 双周汇总：按阶段聚合成败 + BHS 均值 + 优化建议候选 */
  summarizeSince(since: string): Promise<QualitySummary>;
}

// ===========================================================================
// M-HOOK-01 阶段 hook 执行 —— StageConfig.prevHooks / postHooks 的运行时执行器
// 接口清单：runHooks（按 phase 统一调度执行，任一 hook 不 ok → 可阻断）
// 注意：本接缝是编排层侧的结构化接口（与 plugin-runtime 的 Cordis Service 解耦）；
//       plugin-runtime 的 DefaultHookRuntime（seams/hook-runtime）结构上实现本接口。
//       编排层（orc-flow）只 import 本接口，不 import plugin-runtime 实现（AT-1）。
// ===========================================================================

/**
 * 一次 hook 批量执行结果：
 * - ok / violations：确定性阻断项（任一 hook ok=false → 整体阻断，既有语义不变）；
 * - findings：可选「追加检查项 finding」（如团队可写检查脚本的输出，见 ADR-014 D3-3）。
 *   hook 本身不决定是否阻断，由编排层按阶段 gateMode 采纳（audit-only 只记 flag，其余档位阻断）。
 */
export interface HookRunResult {
  ok: boolean;
  violations: string[];
  findings?: string[];
}

export interface HookRuntime {
  /**
   * 按 phase 执行该阶段已注册 hook 并汇总 violations：
   * - 'pre' = 产物生成前（拉上游产物/准备 workspace/注入上下文）；
   * - 'post' = 产物生成后（门禁/规范/lint/覆盖率，可阻断）。
   * - ``input.hookIds`` 非空时**只执行这些 id**（对应 StageConfig.prevHooks/postHooks 声明名单）；
   *   缺省执行该 phase 全部 hook（向后兼容）。
   * 任一 hook 产生 violations → ok=false（编排层据此阻断，StageResult.status='GATE_BLOCKED'）。
   */
  runHooks(
    phase: 'pre' | 'post',
    stageId: string,
    input: { artifacts: string[]; source?: string; hookIds?: string[] },
  ): Promise<HookRunResult>;
}

// ===========================================================================
// M-DOC-01 阶段文档源 —— 人上传的阶段文档读取（文档驱动 SDLC）
// 接口清单：listByStage（读某需求某阶段的最新文档正文，喂给 AI / 校验）
// 注意：编排层（orc-flow）只 import 本接口；实现由 org 的 stageDocuments 仓储提供
//       （api 组合根接线），不 import org（AT-1）。
// ===========================================================================

/** 人上传的阶段文档正文（StageContext.documents 的数据源） */
export interface StageDocumentLike {
  stageId: string;
  title: string;
  content: string;
}

export interface StageDocumentSource {
  /** 读取某需求某阶段的最新文档正文（latest 语义，供 AI 读上游文档 / 校验查文档） */
  listByStage(requirementId: string, stageId: string): Promise<StageDocumentLike[]>;
}
