/**
 * SK-04 测试环节（B2）—— @dlc/orc-flow 内 src/sk04 子包公共出口。
 *
 * 覆盖《SK04-用例粒度档位设计-v1.md》：
 *  - 档位分类器（§1.3 Q1→Q3 决策树 + 排他硬规则）；
 *  - 承诺登记表（§2.2 字段全集 + 默认 promise 映射 + 双时点覆盖率口径 §5.2/§5.3）；
 *  - 双时点调度编排（§3.4/§7.1：T1 前置档 + T2 后置档，复用 FlowTemplateInterpreter readiness 门，
 *    用例生成经注入的 ToolExecutor，MVP 不接真实 LLM）；
 *  - L1 检查规则（§7.3 职责 4：R1/R2/R3/R4/R5）。
 */
export type {
  BatchId,
  BatchManifest,
  CandidateScenario,
  ClassifiedScenario,
  CommitmentEntry,
  CommitmentStatus,
  CoverageReport,
  GenerationSlot,
  PromiseKind,
  ScenarioFacts,
  TestCase,
  Tier,
  TierVerdict,
  UpstreamArtifacts,
} from './types.js';

export {
  classifyScenarioDescription,
  classifyTier,
  extractFactsFromText,
} from './tier-classifier.js';

export {
  TIER_TO_PROMISE,
  TIER_TO_REQUIRES_IMPL,
  buildCommitmentRegistry,
  computeCoverage,
  createCommitment,
  createCommitmentForScenario,
  defaultPromiseFor,
  defaultRequiresImpl,
  defaultStatusFor,
  isDraftPrePostTier,
  isFrontTier,
  isPostTier,
  isPrePromise,
  markGenerated,
  markReady,
  markReviewed,
  mergeCommitments,
  validateCommitment,
  type CommitmentValidationResult,
  type CoverageOptions,
  type CreateCommitmentInput,
} from './commitment-registry.js';

export {
  DEFAULT_COVERAGE_GATE,
  checkR1,
  checkR2,
  checkR3,
  checkR4,
  checkR5,
  runL1Checks,
  type L1CheckInput,
  type L1RuleResult,
  type R2Options,
  type SymbolReferencingCase,
  type TieredCase,
} from './l1-checks.js';

export {
  MANIFEST_PREFIX,
  SK04_T1_NODES,
  SK04_T2_NODES,
  Sk04Scheduler,
  checkGenerationPlan,
  encodeCaseManifest,
  evaluateT1Readiness,
  evaluateT2Readiness,
  findCaseManifest,
  parseCaseManifest,
  planT1,
  planT2,
  type FullScheduleInput,
  type ScheduleResult,
  type Sk04ScheduleOptions,
  type T1Input,
  type T1ReadinessStates,
  type T1Result,
  type T2Input,
  type T2Result,
} from './schedule.js';
