/**
 * @dlc/orc-gate — M-ORC-02 门禁编排：L3 AI 评估（挂载点 B：编排层回调）+ 证据链（F-405）。
 *
 * - L3Evaluator：评估器抽象接口（真实 LLM 实现见 l3-http.ts HttpLlmEvaluator，本文件只定义契约
 *   + 确定性 MockEvaluator）
 * - MockEvaluator：确定性评估器（同一输入 → 同一输出），MVP 默认；也是 HttpLlmEvaluator
 *   缺 token/调用失败时的回退（旁路不阻断，记日志）
 * - writeL3Evidence：评估证据写入注入的 ArtifactStore（Claim Check，GateReport 只存引用）
 *
 * evidenceRef 格式（v0.3 §契约#3）：
 *   evidence/l3/{stageId}/{artifactId}/{attempt}.json
 *
 * 注意：L3 只出判定（score/risk/flagged + 证据），不写 StageState（AT-3）。
 */

import { createHash } from 'node:crypto';
import { CONTRACT_VERSION } from '@dlc/contracts';
import type { ArtifactRef } from '@dlc/contracts';
import type { ArtifactStore } from '@dlc/contracts-internal';
import type {
  EvidenceWriteResult,
  L3Evaluation,
  L3EvaluationInput,
  L3EvidenceRecord,
  L3Evaluator,
} from './types.js';

export type { L3Evaluator } from './types.js';

/**
 * 评估器解析器：evaluatorRef → L3Evaluator。
 * GateConfig.l3.evaluatorRef 经此解析后按阶段/按 profile 分发不同评估器
 * （mock / 规则集版本 / 真实 LLM）；解析不到时调用方回退构造时缺省评估器。
 */
export type L3EvaluatorResolver = (evaluatorRef: string) => L3Evaluator | undefined;

/** 从 Map 构造解析器（组合根装配：register 各 evaluatorRef 的评估器实现） */
export function evaluatorRegistryFrom(map: ReadonlyMap<string, L3Evaluator>): L3EvaluatorResolver {
  return (evaluatorRef: string) => map.get(evaluatorRef);
}

/** Mock 评估器声明模型（防评估器漂移 F-406：真实接入后由实际模型替换） */
export const MOCK_MODEL = 'mock-llm/deterministic-v1';
/** Mock 评估提示词版本 */
export const MOCK_PROMPT_VERSION = 'prompt/l3-gate/mock-v1';

/**
 * 确定性 Mock 评估器：不调用真实 LLM，按可解释规则打分（同一输入 → 同一输出）。
 * 规则（仅用于验证门禁链路，真实语义由真实评估器承载）：
 * - 无产物 → score 0 / high / flagged
 * - 产物 based_on 为空对象：-5/个
 * - stageInputs 中的输入未登记进 based_on（输入版本快照不全）：-25/个
 * - risk：score>=80 low / >=50 medium / 否则 high；flagged = score < 60
 */
export class MockEvaluator implements L3Evaluator {
  async evaluate(input: L3EvaluationInput): Promise<L3Evaluation> {
    const { artifacts, basedOn, stageInputs } = input;
    const notes: string[] = [];
    let score = 100;

    if (artifacts.length === 0) {
      return {
        score: 0,
        risk: 'high',
        flagged: true,
        reasoning: 'mock: 无产物可评估',
        model: MOCK_MODEL,
        promptVersion: MOCK_PROMPT_VERSION,
      };
    }

    for (const a of artifacts) {
      if (Object.keys(a.metaHeader.based_on ?? {}).length === 0) {
        score -= 5;
        notes.push(`产物 '${a.artifactId}' based_on 未登记输入版本`);
      }
    }
    for (const upstream of stageInputs) {
      if (!(upstream.artifactId in basedOn)) {
        score -= 25;
        notes.push(`输入 '${upstream.artifactId}' 未在 based_on 中登记`);
      }
    }

    score = Math.max(0, Math.min(100, score));
    const risk: L3Evaluation['risk'] = score >= 80 ? 'low' : score >= 50 ? 'medium' : 'high';
    const flagged = score < 60;
    const reasoning = notes.length > 0 ? `mock: ${notes.join('; ')}` : 'mock: 未发现风险';

    return { score, risk, flagged, reasoning, model: MOCK_MODEL, promptVersion: MOCK_PROMPT_VERSION };
  }
}

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export interface WriteL3EvidenceInput {
  stageId: string;
  artifacts: ArtifactRef[];
  evaluatorRef: string;
  evaluation: L3Evaluation;
  /** 评估所见的输入版本快照（与 based_on 对齐） */
  basedOn: Record<string, string>;
}

/**
 * 把 L3 评估证据写入 ArtifactStore（MVP：内存/文件），返回 evidenceRef 字符串。
 * evidenceRef = evidence/l3/{stageId}/{artifactId}/{attempt}.json
 * artifactId 取本阶段首个产物；attempt 固定 1 ——
 *   // TODO(seams): 接缝 GateChainInput 无 attempt 字段；attempt 递增（F-403 重执行）由 orc-flow 掌握，
 *   //               如需要本包感知 attempt，需在接缝补字段，交集成阶段主 agent 裁决。
 */
export async function writeL3Evidence(
  store: ArtifactStore,
  input: WriteL3EvidenceInput,
): Promise<EvidenceWriteResult> {
  const primaryId = input.artifacts[0]?.artifactId ?? 'all';
  const attempt = 1;
  const ref = `evidence/l3/${input.stageId}/${primaryId}/${attempt}.json`;
  const createdAt = new Date().toISOString();

  const record: L3EvidenceRecord = {
    evaluatorRef: input.evaluatorRef,
    model: input.evaluation.model ?? MOCK_MODEL,
    promptVersion: input.evaluation.promptVersion ?? MOCK_PROMPT_VERSION,
    inputs: input.basedOn,
    rawOutput: {
      score: input.evaluation.score,
      risk: input.evaluation.risk,
      flagged: input.evaluation.flagged,
      reasoning: input.evaluation.reasoning,
    },
    // F-405：本链 L1/L2 短路在前，L3 恒在 L1/L2 通过后运行 → 不存在规则覆盖 AI 判定的场景，
    // 数组预留（挂载点 B 的 L3 先行形态 / 未来非短路链可填充）。
    ruleOverrides: [],
    createdAt,
  };

  const content = JSON.stringify(record, null, 2);
  const evidenceRef: ArtifactRef = {
    artifactId: ref,
    type: 'doc',
    stage: input.stageId,
    version: 'v1',
    uri: ref,
    checksum: sha256Hex(content),
    metaHeader: {
      type: 'evidence',
      stage: input.stageId,
      generated_at: createdAt,
      contractVersion: CONTRACT_VERSION,
      based_on: input.basedOn,
    },
  };

  await store.put({ ref: evidenceRef, content });
  return { ref };
}
