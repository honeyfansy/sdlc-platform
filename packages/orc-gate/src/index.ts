/**
 * @dlc/orc-gate — M-ORC-02 门禁编排（S0-3 骨架 → P3 实现）。
 *
 * 职责：L1 JSON Schema 规范 / L2 确定性规则 / L3 AI 评估（shadow 默认）三层质量门禁，
 * 责任链 L1→L2→L3 短路，GateReport 唯一汇聚点（decision/decidedBy/l1/l2/l3/evidenceRef）。
 * 只产判定，不写 StageState（AT-3）；GATE_BLOCKED 走 200 业务体由编排层/HTTP 层映射（AT-6）。
 *
 * 依赖注入：构造 GateChainImpl 时注入 ArtifactStore（存 evidence）+ Observability（gate 事件）
 * + 可选 L3Evaluator（缺省 MockEvaluator，确定性；注入 HttpLlmEvaluator 即接入真实 LLM，
 * 缺 token/调用失败自动回退 MockEvaluator，旁路不阻断）。
 */

export { PACKAGE_NAME, PACKAGE_VERSION } from './package-info.js';

// 接缝实现
export { GateChainImpl, resolveGateDecision } from './gate-chain.js';
export type { GateChainDeps } from './gate-chain.js';
// 门禁档位（ADR-014 D1）：GateConfig[] → 最严档位
export { mergeGateMode } from './merge-config.js';

// L1 / L2
export { runL1, L1_META_HEADER_SCHEMA, isContractVersionCompatible, requireReviewedGate } from './l1.js';
export { driftCheck, runL2, L2_RULE_IDS } from './l2.js';

// 缺口③ 门禁 hook 化：L1/L2/L3 封装成可组装校验 hook（pre/post 可挂，与 GateChain 并存：
// GateChain=ArtifactRef 级全量校验，GateHook=string[] 级可组装校验）
export { createGateHooks, gateHooks, GATE_L1_HOOK_ID, GATE_L2_HOOK_ID, GATE_L3_HOOK_ID } from './gate-hook.js';
export type { GateHook, GateHookOptions, GateHookRunResult } from './gate-hook.js';

// B1 覆盖率门禁：AC 基线结构 + 用例计划完整度（AC 映射率）纯函数 + report-only 门禁判定
export {
  computeCoverage,
  isAcBaseline,
  isAcMapping,
  MAX_ACS_PER_TEST_CASE,
} from './coverage.js';
export type { AcBaseline, AcItem, AcMapping, AcMappingEntry, AcTag, CoverageResult } from './coverage.js';
export {
  evaluateCoverageGate,
  DEFAULT_GATE_LINE,
  DEFAULT_PER_REQUIREMENT_FLOOR,
} from './coverage-gate.js';
export type {
  CoverageGateInput,
  CoverageGateParams,
  CoverageGateResult,
  CoverageSummary,
} from './coverage-gate.js';

// 缺口⑨/⑩：工程+git+分支完整性（L2 规则 git-engineering-completeness）+
// ArchitectureSchema 结构化校验（L2 规则 architecture-schema-valid）纯函数
export { checkGitEngineeringCompleteness, validateArchitectureSchema } from './git-schema.js';
export type {
  ArchitectureSchemaViolation,
  GitEngineeringCompletenessInput,
  GitEngineeringCompletenessResult,
  GitEngineeringViolation,
  GitEngineeringViolationCode,
} from './git-schema.js';

// 缺口⑪/⑫：测试结果全通过 pass gate（阶段级放行开关 + 最低通过率阈值）+ TestResultReport 结构化校验
// （L2 规则 test-result-report）纯函数
export {
  checkTestPassGate,
  validateTestResultReport,
  DEFAULT_COVERAGE_GATE_LINE,
  DEFAULT_MIN_PASS_RATE,
} from './test-report.js';
export type {
  TestPassGateOptions,
  TestPassGateResult,
  TestPassGateViolation,
  TestReportViolation,
} from './test-report.js';

// L3 评估器抽象 + 确定性 Mock + 证据链 + evaluatorRef 分发解析器
export {
  MockEvaluator,
  writeL3Evidence,
  MOCK_MODEL,
  MOCK_PROMPT_VERSION,
  evaluatorRegistryFrom,
} from './l3.js';
export type { L3EvaluatorResolver } from './l3.js';
export type { L3Evaluator } from './types.js';

// L3 真实 LLM 评估器（任务 #5：GateChainImpl 注入 l3Evaluator 即接入真实 LLM；
// 缺 DLC_LLM_API_KEY / 调用失败 → 回退 MockEvaluator，旁路不阻断、记日志）
export {
  HttpLlmEvaluator,
  createHttpLlmEvaluator,
  buildHttpLlmPrompt,
  extractJsonObject,
  DEFAULT_L3_LLM_BASE_URL,
  DEFAULT_L3_LLM_MODEL,
  HTTP_LLM_PROMPT_VERSION,
} from './l3-http.js';
export type { HttpLlmEvaluatorOptions } from './l3-http.js';

// L3 规则集（WBS 7.1 LLM 标志风险：只标记不阻断，规则集版本化演进；
// 真实 LLM 评估由 plugin-runtime gate-l3 provider-llm 承载，此处是 orc-gate 侧确定性规则集）
export {
  L3RuleRegistry,
  DEFAULT_L3_RULE_REGISTRY,
  RuleBasedL3Evaluator,
  createRuleBasedL3Evaluator,
  L3_RULES_V1,
  L3_RULES_V1_VERSION,
  L3_RULES_REQUIREMENT_V1,
  L3_RULES_REQUIREMENT_V1_VERSION,
  L3_RULES_ARCHITECTURE_V1,
  L3_RULES_ARCHITECTURE_V1_VERSION,
  RULE_BASED_MODEL,
  RULE_BASED_PROMPT_VERSION,
} from './l3-rules.js';
export type { L3Rule, L3RuleSet, L3RuleSeverity, L3RuleHit } from './l3-rules.js';

// 配置归并（只严不松 F-1002）
export { mergeGateConfigs, mergeBasedOn } from './merge-config.js';

// 内部类型
export type {
  EffectiveGateConfig,
  L1Result,
  L2Result,
  L2RuleInput,
  L2CoverageRuleInput,
  L3Evaluation,
  L3EvaluationInput,
  L3EvidenceRecord,
  L3RuleOverride,
  EvidenceWriteResult,
} from './types.js';
