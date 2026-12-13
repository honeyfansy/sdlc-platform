/**
 * @dlc/orc-gate — M-ORC-02 门禁编排：模块内部类型（非接缝类型）。
 *
 * 只依赖 @dlc/contracts（数据契约）+ @dlc/contracts-internal（服务接缝，纯类型）。
 * 本文件是 orc-gate 内部实现细节，不进 contracts-internal（接缝冻结，不增删改）。
 */

import type { ArtifactRef, GateConfig } from '@dlc/contracts';
import type { AcBaseline, AcMapping } from './coverage.js';
import type { CoverageSummary } from './coverage-gate.js';
import type { GitEngineeringCompletenessInput } from './git-schema.js';

/** 门禁档位（ADR-014 D1）：只调判定强度，不动判定逻辑 */
export type GateMode = NonNullable<GateConfig['mode']>;

/** GateConfig[]（F-1002 三层合并产物）归并后的“有效门禁配置” */
export interface EffectiveGateConfig {
  /** 门禁档位（ADR-014 D1）：多源合并取最严，缺省 standard */
  mode?: GateMode;
  /** L1 规范检查：schema 名（可选，缺省只跑基础契约检查：meta-header + 基本字段非空） */
  l1?: { schema?: string };
  /** L2 规则检查：确定性规则字符串并集（去重） */
  l2: { rules: string[] };
  /** L3 AI 评估：evaluatorRef + mode（多源合并 mode 只严不松：任一 block → block） */
  l3?: { evaluatorRef: string; mode: 'shadow' | 'block' };
}

/** L1 检查结果（确定性） */
export interface L1Result {
  passed: boolean;
  errors: string[];
}

/** L2 规则检查结果（确定性） */
export interface L2Result {
  passed: boolean;
  violations: string[];
  /**
   * 覆盖率规则（ac-mapping-coverage）的判定决策：仅当该规则声明且未达标时存在
   * （'flag' = report-only / 'block' = blockMode）；达标或未声明时为 undefined，
   * GateChainImpl 对普通规则违规一律按 'block' 处理（只严不松）。
   */
  decision?: 'pass' | 'flag' | 'block';
  /** ac-mapping-coverage 规则运行后的覆盖率汇总（仅该规则声明且输入齐备时存在） */
  coverage?: CoverageSummary;
}

/** L2 覆盖率规则输入：AC 冻结基线 + 用例映射（GateChainImpl 从 ArtifactStore 解析后传入） */
export interface L2CoverageRuleInput {
  baseline: AcBaseline;
  mapping: AcMapping;
  /** 总量门禁线（百分比，默认 80；规则字符串参数可覆盖） */
  gateLine?: number;
  /** 单需求下限（百分比，默认 60；规则字符串参数可覆盖） */
  perRequirementFloor?: number;
  /** V2 阻断开关（默认 false = report-only，最多 flag；规则字符串参数可覆盖） */
  blockMode?: boolean;
}

/** L2 规则检查的输入（内部展开，stageInputs 供 drift-check 规则对齐上游版本） */
export interface L2RuleInput {
  artifacts: ArtifactRef[];
  /** 上游产物引用（= StageContext.stageInputs），drift-check 用它推导 upstreamLatest */
  stageInputs: ArtifactRef[];
  /** 规则字符串列表（如 'required-artifact-types:req-doc,arch-doc'、'based-on-key:req'、'drift-check'、'ac-mapping-coverage:80,60'、'git-engineering-completeness:report-only'、'architecture-schema-valid'） */
  rules: string[];
  /** ac-mapping-coverage 规则所需的覆盖率输入；声明了该规则但输入缺失 → 违规（只严不松，无法验证即不通过） */
  coverage?: L2CoverageRuleInput;
  /**
   * architecture-schema-valid 规则输入：架构 schema 文档（ArchitectureSchema，缺口⑩）；
   * 声明了该规则但输入缺失 → 违规（只严不松，无法验证即不通过）
   */
  architectureSchema?: unknown;
  /**
   * git-engineering-completeness 规则输入：从架构 schema / 产物解析出的 repo/branch +
   * 是否声明架构 schema（缺口⑨）；声明了该规则但输入缺失 → 违规（只严不松）
   */
  gitEngineering?: GitEngineeringCompletenessInput;
  /**
   * test-result-report 规则输入：测试结果报告（TestResultReport，缺口⑫）；
   * 声明了该规则但输入缺失 → 违规（只严不松，无法验证即不通过）
   */
  testReport?: unknown;
  /**
   * 阶段级放行开关（产品在页面开启，缺口⑪）：true = 允许测试非 100% 通过也放行
   * （failed>0 仅 flag 标红不阻断；false/缺省 = 必须全通过 failed=0 才放行）
   */
  allowNonFullPass?: boolean;
}

/** L3 评估器输入（评估器所见：产物引用 + 上下文 + 与 based_on 对齐的输入版本快照） */
export interface L3EvaluationInput {
  evaluatorRef: string;
  artifacts: ArtifactRef[];
  /** 合并后的输入版本快照（= mergeBasedOn(artifacts)） */
  basedOn: Record<string, string>;
  /** 上游产物引用（供评估器对照输入版本） */
  stageInputs: ArtifactRef[];
  /**
   * 产物内容（artifactId → 文本正文，Claim Check 解析结果；供语义规则 / 真实 LLM 评估内容）。
   * 缺省 undefined = 未解析（评估器可回退到元数据面启发式）。
   */
  artifactContents?: Record<string, string>;
  projectId: string;
  stageId: string;
  traceId: string;
}

/** L3 评估输出（确定性评估器必须：同一输入 → 同一输出） */
export interface L3Evaluation {
  score: number; // 0-100
  risk: 'low' | 'medium' | 'high';
  flagged: boolean;
  reasoning: string;
  /** 实际评估模型（防评估器漂移，F-406 门禁元指标） */
  model?: string;
  /** 评估提示词版本 */
  promptVersion?: string;
}

/** L3 评估器抽象（真实 LLM 接入留集成阶段；MockEvaluator 为确定性实现） */
export interface L3Evaluator {
  evaluate(input: L3EvaluationInput): Promise<L3Evaluation>;
}

/** F-405：规则覆盖 AI 判定时逐条留痕（本链 L1/L2 短路在前，L3 恒在 L1/L2 通过后运行，故 MVP 为空数组） */
export interface L3RuleOverride {
  ruleId: string;
  override: 'block';
  reason: string;
}

/** L3 评估证据记录（写入 ArtifactStore，GateReport.evidenceRef 只存引用，Claim Check） */
export interface L3EvidenceRecord {
  evaluatorRef: string;
  model: string;
  promptVersion: string;
  /** 评估所见的输入版本（与 based_on 对齐） */
  inputs: Record<string, string>;
  /** LLM 原始推理（MVP：确定性 mock 的推理文本） */
  rawOutput: {
    score: number;
    risk: 'low' | 'medium' | 'high';
    flagged: boolean;
    reasoning: string;
  };
  ruleOverrides: L3RuleOverride[];
  createdAt: string;
}

/** 证据写入结果 */
export interface EvidenceWriteResult {
  /** evidence/l3/{stageId}/{artifactId}/{attempt}.json */
  ref: string;
}
