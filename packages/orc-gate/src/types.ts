/**
 * @dlc/orc-gate — M-ORC-02 门禁编排：模块内部类型（非接缝类型）。
 *
 * 只依赖 @dlc/contracts（数据契约）+ @dlc/contracts-internal（服务接缝，纯类型）。
 * 本文件是 orc-gate 内部实现细节，不进 contracts-internal（接缝冻结，不增删改）。
 */

import type { ArtifactRef } from '@dlc/contracts';

/** GateConfig[]（F-1002 三层合并产物）归并后的“有效门禁配置” */
export interface EffectiveGateConfig {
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
}

/** L2 规则检查的输入（内部展开，stageInputs 供 drift-check 规则对齐上游版本） */
export interface L2RuleInput {
  artifacts: ArtifactRef[];
  /** 上游产物引用（= StageContext.stageInputs），drift-check 用它推导 upstreamLatest */
  stageInputs: ArtifactRef[];
  /** 规则字符串列表（如 'required-artifact-types:req-doc,arch-doc'、'based-on-key:req'、'drift-check'） */
  rules: string[];
}

/** L3 评估器输入（评估器所见：产物引用 + 上下文 + 与 based_on 对齐的输入版本快照） */
export interface L3EvaluationInput {
  evaluatorRef: string;
  artifacts: ArtifactRef[];
  /** 合并后的输入版本快照（= mergeBasedOn(artifacts)） */
  basedOn: Record<string, string>;
  /** 上游产物引用（供评估器对照输入版本） */
  stageInputs: ArtifactRef[];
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
