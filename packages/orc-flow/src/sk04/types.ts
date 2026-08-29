/**
 * SK-04 测试环节 — 共享类型（packages/orc-flow/src/sk04 子包内部使用）。
 *
 * 对齐《SK04-用例粒度档位设计-v1.md》：
 *  - `Tier` / `PromiseKind` / `CommitmentStatus` —— §1.2 四档定义 + §2.2 承诺登记表字段枚举；
 *  - `ScenarioFacts` / `CandidateScenario` —— §1.3 档位判定检查清单（Q1→Q3 决策树的语义事实）；
 *  - `TestCase` / `BatchManifest` / `CoverageReport` —— §3.4 双时点调度（T1/T2）的产物形态。
 *
 * 架构红线（DEVELOPMENT.md §2）：本包只 import @dlc/contracts + @dlc/contracts-internal；
 * 本文件为纯类型，仅依赖数据契约的类型面。
 */
import type { ArtifactRef } from '@dlc/contracts';

/** 四档用例粒度（SK-04 §1.2）：E2E / API 契约 / 集成 / 单元。一条用例只能归属一档。 */
export type Tier = 'e2e' | 'api-contract' | 'integration' | 'unit';

/** 承诺时点（SK-04 §2.2 promise 字段）：pre=前置 / draft-pre-post=草案前置细节后补 / post=后置。 */
export type PromiseKind = 'pre' | 'draft-pre-post' | 'post';

/** 承诺登记表 status（SK-04 §2.2）：draft / reviewed / ready / pending-post。 */
export type CommitmentStatus = 'draft' | 'reviewed' | 'ready' | 'pending-post';

/** 双时点批次：v1 = T1 前置档（E2E/API/集成草案），v2 = T2 后置档合并（+单元/集成细节）。 */
export type BatchId = 'v1' | 'v2';

/**
 * §1.3 档位判定检查清单的语义事实（Q1→Q3 决策树的输入）。
 * MVP 中由策略阶段/人工标注，或由 `extractFactsFromText` 从场景描述启发式提取（确定性，不接 LLM）。
 */
export interface ScenarioFacts {
  /** Q1：覆盖用户可感知的完整业务目标 */
  fullBusinessGoal: boolean;
  /** Q1：有明确入口（UI 操作/触发事件）与可观测出口（结果持久化/外部系统响应） */
  hasEntryAndExit: boolean;
  /** Q1：跨 ≥1 个系统边界 */
  crossesSystemBoundary: boolean;
  /** Q1：跨 ≥2 个服务链路 */
  spansServiceLink: boolean;
  /** 仅单接口调用（E2E 排他硬规则：单接口调用不算 E2E） */
  singleInterfaceCall: boolean;
  /** Q2：被测对象为单个接口契约（endpoint / RPC 方法 / 消息 schema） */
  singleInterfaceContract: boolean;
  /** Q2：断言基于契约字段（入参/出参结构、必填性、类型/枚举、错误码、鉴权、状态码） */
  assertsOnContractFields: boolean;
  /** 涉及跨接口的完整业务流（API 排他硬规则：升 E2E） */
  crossInterfaceFullFlow: boolean;
  /** 断言深入实现行为（如内部状态）（API 排他硬规则：非契约级） */
  assertsInternalBehavior: boolean;
  /** Q3：跨 ≥2 模块/服务的交互（调用链/消息传递/数据流转/替身行为/事务边界） */
  crossModuleInteraction: boolean;
  /** 单服务内部逻辑（集成排他硬规则：降单元；E2E 排他硬规则：不算 E2E） */
  singleServiceInternalLogic: boolean;
}

/** 候选场景：id + 描述 + 需求/契约映射 + 判定事实（档位分类器输入）。 */
export interface CandidateScenario {
  id: string;
  /** 场景描述（供 reason/报告；启发式提取事实的文本源）。 */
  description: string;
  /** 映射的冻结 AC/需求条目 ID（承诺登记表 `mapped_req_ids` 的数据源）。 */
  reqIds: string[];
  /** 来源契约引用（req 条目 ID / arch 契约段 ID，承诺登记表 `contract_ref` 数据源）。 */
  contractRef?: string;
  facts: ScenarioFacts;
}

/** 档位裁决结果（classifyTier 输出）。 */
export interface TierVerdict {
  scenarioId: string;
  tier: Tier;
  /** 决策路径 + 触发的排他硬规则（人可读，供报告/测试断言）。 */
  reason: string;
}

/** 已分类场景（分类器输出与登记表/调度的中间形态）。 */
export interface ClassifiedScenario {
  scenario: CandidateScenario;
  verdict: TierVerdict;
}

/** 承诺登记表条目（SK-04 §2.2 机器可读字段全集，随 test-case 产物输出）。 */
export interface CommitmentEntry {
  tier: Tier;
  promise: PromiseKind;
  requires_impl: boolean;
  contract_ref: string;
  mapped_req_ids: string[];
  status: CommitmentStatus;
  generated_at: string;
  reviewed_at: string | null;
}

/** 单条测试用例（MVP 形态：内容由注入的 ToolExecutor 产出清单，调度器校验/组装）。 */
export interface TestCase {
  caseId: string;
  scenarioId: string;
  tier: Tier;
  title: string;
  asserts: string[];
  /** 断言引用的 dev 产物真实符号（单元档必填，R5 检查对象，防幻觉伪覆盖）。 */
  symbolRefs: string[];
  batch: BatchId;
  status: 'draft' | 'reviewed' | 'ready';
}

/** 双时点覆盖率报告（SK-04 §5.3：前置档 cov_front / 总 cov_total 双口径判定）。 */
export interface CoverageReport {
  scope: 'front' | 'total';
  /** 已被映射覆盖的冻结 AC（分子）。 */
  coveredACs: string[];
  /** 冻结 AC 全集（分母，req-doc 过 review 时人工签核冻结，执行方无权增删）。 */
  frozenACs: string[];
  /** 覆盖率 0~1。 */
  rate: number;
  /** 门禁线（默认 0.8 = 80%，SK-04 §5.4 定案）。 */
  gate: number;
  /** rate ≥ gate（T1 前置档 / T2 总覆盖率均按此阻断语义）。 */
  meetsGate: boolean;
}

/** 单批产物清单（用例集 + 承诺登记表 + 覆盖率报告）。 */
export interface BatchManifest {
  batch: BatchId;
  cases: TestCase[];
  commitments: CommitmentEntry[];
  coverage: CoverageReport;
  generatedAt: string;
}

/** 用例生成计划槽位（调度器裁决"该生成什么"，与工具实际产出做完整性对账）。 */
export interface GenerationSlot {
  scenarioId: string;
  tier: Tier;
  /** T1：front（E2E/API）/ integration-draft；T2：unit / integration-detail。 */
  kind: 'front' | 'integration-draft' | 'unit' | 'integration-detail';
}

/** 阶段输入产物（只读，上下文封闭 F-302：T1 不读任何代码产物）。 */
export type UpstreamArtifacts = ArtifactRef[];
