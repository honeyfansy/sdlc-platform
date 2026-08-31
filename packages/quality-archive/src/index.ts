/**
 * @dlc/quality-archive — M-QA-01 产物质量档案（WBS 4.4：质量档案 + 学习闭环）。
 *
 * 职责：
 *  - 产物质量档案（BHS + 成败记录）：append-only 记录每次阶段终态（done/blocked/failed）
 *    的 BHS 行为健康分与成败原因，**旁路**写入（失败不阻断主流程，与 audit()/emit() 同风格）；
 *  - 学习闭环按单条需求评估（缺口⑱⑲）：evaluateRequirement 按需求聚合该需求全部阶段的
 *    产物质量记录，产出 { byStage, avgBhs, failureRate, priority, suggestions }；高优先级
 *    （failed 或 avgBhs<60）问题经 listHighPriority 即时呈现给使用者，由使用者判断是否优化；
 *    使用者确认后 submitOptimization（人 review 决策）：approve → 评估建议经
 *    LearningKnowledgeWriter（结构性最小接口，避免叶子包 import @dlc/knowledge-base，AT-1）
 *    写入知识库（经验入库）；reject → 记录「已驳回」。**改规则（L1/L2/L3 规则清单）留 TODO**，
 *    规则引擎（orc-gate 规则清单 / prompt-library 提示词）提供 update API 后接线（见类内注释）。
 *  - 旧「双周汇总」summarizeSince 保留：QualityArchive 契约（contracts-internal）要求，
 *    仍可按时间窗聚合，但学习闭环的输入已切到按需求评估（周期强制有毛病，改为按单条需求）。
 *
 * BHS 简化说明：本包导出纯函数 computeQualityBhs 用「简化 BHS（Rb=retries, T=tokens）」——
 *   BHS = clamp(100 - retries×20 - max(0, ceil((tokens-tokenBaseline)/tokensPerUnit))×2, 0, 100)
 *   完整公式（Rf 语义回退 / Rh 幻觉回退 / S 冗余步数）需事件流，留集成阶段对齐
 *   observability/computeBhsFromEvents（本包只收调用方算好的 bhsScore，语义对齐即可）。
 *
 * 只依赖 @dlc/contracts（数据契约）+ @dlc/contracts-internal（QualityArchive 接缝，纯类型）
 * + pg + node:*，不 import 任何其他 orc-* 包（AT-1 叶子边界）。
 */
import type {
  ArtifactQualityEntry,
  QualityArchive,
  QualitySummary,
  StageQualityAggregate,
} from '@dlc/contracts-internal';

/** computeQualityBhs 入参（tokenBaseline / tokensPerUnit 可覆写；缺省基线 0、每 1000 token 一单位） */
export interface ComputeQualityBhsInput {
  retries: number;
  tokens: number;
  tokenBaseline?: number;
  tokensPerUnit?: number;
}

/**
 * 简化 BHS（Rb=retries, T=tokens）：
 *   BHS = clamp(100 - retries×20 - max(0, ceil((tokens-tokenBaseline)/tokensPerUnit))×2, 0, 100)
 * 完整 Rf/Rh/S 需事件流，留集成阶段对齐 observability/computeBhsFromEvents。
 */
export function computeQualityBhs(input: ComputeQualityBhsInput): number {
  const { retries, tokens, tokenBaseline = 0, tokensPerUnit = 1000 } = input;
  const retryPenalty = retries * 20;
  const tokenUnits = Math.max(0, Math.ceil((tokens - tokenBaseline) / tokensPerUnit));
  const tokenPenalty = tokenUnits * 2;
  return Math.max(0, Math.min(100, 100 - retryPenalty - tokenPenalty));
}

/**
 * 优化建议候选生成（纯函数、确定性，学习闭环输入）：
 *  - failed>0       → 「阶段 X 失败率高，建议检查门禁/执行体」；
 *  - avgBhs<60      → 「阶段 X BHS 偏低，建议复核 prompt/规则」；
 *  - blocked 占比>50% → 「阶段 X 门禁拦截频繁，建议复核 L2 规则误杀」。
 */
export function generateQualitySuggestions(
  byStage: Record<string, StageQualityAggregate>,
): string[] {
  const suggestions: string[] = [];
  for (const [stageId, agg] of Object.entries(byStage)) {
    const total = agg.done + agg.blocked + agg.failed;
    if (total === 0) continue;
    if (agg.failed > 0) {
      suggestions.push(`阶段 ${stageId} 失败率高，建议检查门禁/执行体`);
    }
    if (agg.avgBhs !== undefined && agg.avgBhs < 60) {
      suggestions.push(`阶段 ${stageId} BHS 偏低，建议复核 prompt/规则`);
    }
    if (agg.blocked / total > 0.5) {
      suggestions.push(`阶段 ${stageId} 门禁拦截频繁，建议复核 L2 规则误杀`);
    }
  }
  return suggestions;
}

// ===========================================================================
// 缺口⑱⑲：按需求评估 + 优先级 + 高优先级即时提示 + 人 review 闭环（经验入库）
// ===========================================================================

/** 需求级优先级（确定性判定）：high / medium / low。 */
export type RequirementPriority = 'high' | 'medium' | 'low';

/**
 * 单条需求的学习评估（按需求聚合，替代「按时间切」的双周汇总作为学习闭环输入）。
 * 需求维度 = ArtifactQualityEntry.projectId：org 契约「需求即项目」
 * （requirement.projectId 即 flowEngine projectId，一条需求跑一条 5 阶段流程），零契约变更。
 */
export interface RequirementEvaluation {
  requirementId: string;
  /** 该需求各阶段的成败聚合（与 QualitySummary.byStage 同构，供 generateQualitySuggestions 复用）。 */
  byStage: Record<string, StageQualityAggregate>;
  /** 需求级 BHS 均值（该需求全部记录的 bhsScore 均值；无 bhsScore 记录时省略）。 */
  avgBhs?: number;
  /** 失败率 0~1（failed / 总样本，保留 3 位小数）。 */
  failureRate: number;
  /** 优先级：high=有 failed 或 avgBhs<60；medium=blocked 占比>50%；否则 low。 */
  priority: RequirementPriority;
  /** 优化建议候选（generateQualitySuggestions：失败率高 / BHS 偏低 / 门禁误杀）。 */
  suggestions: string[];
}

/** 人 review 后的优化决策（approve=建议经验入库；reject=记录已驳回，不采纳）。 */
export type OptimizationDecision = 'approve' | 'reject';

/**
 * 经验入库写入口（结构性最小接口）：只暴露学习闭环需要的 writeBack 形状，
 * 避免叶子包 import @dlc/knowledge-base（AT-1 依赖边界）。实际接线由组合根
 * （@dlc/api learning-routes）把 KnowledgeLibrary.writeBack 包一层（action 固定 add）注入。
 */
export interface LearningExperienceWrite {
  title: string;
  content: string;
  space: string;
  sourceRef: string;
  type?: string;
  tags?: string[];
  confidence?: number;
}

/** 学习闭环经验写入器（结构性接口；InMemoryKnowledgeLibrary.writeBack 可满足，不 import）。 */
export interface LearningKnowledgeWriter {
  writeBack(w: LearningExperienceWrite): Promise<unknown>;
}

/** submitOptimization 的决策记录（审计：approve/reject 都可回溯，append-only）。 */
export interface OptimizationDecisionRecord {
  requirementId: string;
  decision: OptimizationDecision;
  /** 决策时间（ISO）。 */
  at: string;
  /** approve 且经验成功入库时为 true（reject / 无建议 / 未注入写入器 / 写入失败为 false）。 */
  applied: boolean;
  /** 写入知识库的经验条数（approve 时 0 或 1）。 */
  writtenCount: number;
  /** 补充说明（已驳回 / 无建议可入库 / 未注入写入器 / 写入失败原因）。 */
  note?: string;
}

/**
 * 按需求评估的学习闭环接缝（结构性接口）：InMemoryQualityArchive 实现；
 * 集成阶段 PostgresQualityArchive 实现同一接口（签名零改动，组合根注入真实实现）。
 */
export interface RequirementLearningArchive {
  evaluateRequirement(requirementId: string): Promise<RequirementEvaluation>;
  listEvaluations(): Promise<RequirementEvaluation[]>;
  listHighPriority(): Promise<RequirementEvaluation[]>;
  submitOptimization(
    requirementId: string,
    decision: OptimizationDecision,
    writer?: LearningKnowledgeWriter,
  ): Promise<OptimizationDecisionRecord>;
}

/**
 * 需求级优先级判定（纯函数、确定性，测试直连）：
 *  - failed>0 或 avgBhs<60            → 'high'（高优先级问题，即时呈现给使用者）；
 *  - 否则 blocked 占比 >50%           → 'medium'（门禁拦截多，复核规则误杀）；
 *  - 否则                              → 'low'。
 * 边界：avgBhs 恰好 60 不触发 high；blocked 占比恰好 0.5 不算「多」。
 */
export function determineRequirementPriority(
  totals: { failed: number; blocked: number; total: number },
  avgBhs?: number,
): RequirementPriority {
  if (totals.failed > 0 || (avgBhs !== undefined && avgBhs < 60)) return 'high';
  if (totals.total > 0 && totals.blocked / totals.total > 0.5) return 'medium';
  return 'low';
}

function roundTo3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * 按需求聚合产物质量记录 → RequirementEvaluation（纯函数，evaluateRequirement/listEvaluations 共用）。
 * 逐阶段聚合 done/blocked/failed + 阶段 BHS 均值（喂 generateQualitySuggestions）；
 * 需求级 avgBhs（喂优先级判定）、failureRate、priority、suggestions 同层产出。
 */
export function buildRequirementEvaluation(
  requirementId: string,
  entries: ArtifactQualityEntry[],
): RequirementEvaluation {
  const byStage: Record<string, StageQualityAggregate> = {};
  const stageBhsSum = new Map<string, number>();
  const stageBhsCount = new Map<string, number>();
  let failed = 0;
  let blocked = 0;
  let bhsSum = 0;
  let bhsCount = 0;
  for (const e of entries) {
    const agg = (byStage[e.stageId] ??= { done: 0, blocked: 0, failed: 0 });
    agg[e.outcome] += 1;
    if (e.outcome === 'failed') failed += 1;
    if (e.outcome === 'blocked') blocked += 1;
    if (e.bhsScore !== undefined) {
      stageBhsSum.set(e.stageId, (stageBhsSum.get(e.stageId) ?? 0) + e.bhsScore);
      stageBhsCount.set(e.stageId, (stageBhsCount.get(e.stageId) ?? 0) + 1);
      bhsSum += e.bhsScore;
      bhsCount += 1;
    }
  }
  for (const [stageId, agg] of Object.entries(byStage)) {
    const cnt = stageBhsCount.get(stageId) ?? 0;
    if (cnt > 0) agg.avgBhs = roundTo1((stageBhsSum.get(stageId) ?? 0) / cnt);
  }
  const total = entries.length;
  const avgBhs = bhsCount > 0 ? roundTo1(bhsSum / bhsCount) : undefined;
  return {
    requirementId,
    byStage,
    ...(avgBhs !== undefined ? { avgBhs } : {}),
    failureRate: total > 0 ? roundTo3(failed / total) : 0,
    priority: determineRequirementPriority({ failed, blocked, total }, avgBhs),
    suggestions: generateQualitySuggestions(byStage),
  };
}

function roundTo1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * 内存质量档案（MVP 缺省实现，重启不持久）：
 *  - byStage：按 stageId 索引（summarizeSince 按时间窗聚合，契约保留）；
 *  - byRequirement：按需求索引（需求即项目：entry.projectId），evaluateRequirement/listHighPriority
 *    等学习闭环 API 的数据源；recordArtifactQuality 双索引同时 append。
 */
export class InMemoryQualityArchive implements QualityArchive {
  private readonly byStage = new Map<string, ArtifactQualityEntry[]>();
  /** 需求维度索引：requirementId（= ArtifactQualityEntry.projectId）→ append-only 记录。 */
  private readonly byRequirement = new Map<string, ArtifactQualityEntry[]>();
  /** 人 review 决策日志（append-only 审计：approve/reject 都可回溯）。 */
  private readonly optimizationLog: OptimizationDecisionRecord[] = [];

  async recordArtifactQuality(entry: ArtifactQualityEntry): Promise<void> {
    const list = this.byStage.get(entry.stageId) ?? [];
    list.push(entry);
    this.byStage.set(entry.stageId, list);
    // 需求即项目（org 契约）：flowEngine 记录的 projectId 即 requirement.projectId
    const reqList = this.byRequirement.get(entry.projectId) ?? [];
    reqList.push(entry);
    this.byRequirement.set(entry.projectId, reqList);
  }

  async summarizeSince(since: string): Promise<QualitySummary> {
    const byStage: Record<string, StageQualityAggregate> = {};
    let totalSamples = 0;
    let bhsSum = 0;
    let bhsCount = 0;
    for (const [stageId, entries] of this.byStage) {
      const inWindow = entries.filter((e) => e.timestamp >= since);
      if (inWindow.length === 0) continue;
      const agg: StageQualityAggregate = { done: 0, blocked: 0, failed: 0 };
      let stageBhsSum = 0;
      let stageBhsCount = 0;
      for (const e of inWindow) {
        agg[e.outcome] += 1;
        if (e.bhsScore !== undefined) {
          stageBhsSum += e.bhsScore;
          stageBhsCount += 1;
          bhsSum += e.bhsScore;
          bhsCount += 1;
        }
      }
      totalSamples += inWindow.length;
      if (stageBhsCount > 0) agg.avgBhs = roundTo1(stageBhsSum / stageBhsCount);
      byStage[stageId] = agg;
    }
    return {
      since,
      byStage,
      totalSamples,
      ...(bhsCount > 0 ? { avgBhs: roundTo1(bhsSum / bhsCount) } : {}),
      suggestions: generateQualitySuggestions(byStage),
    };
  }

  // =========================================================================
  // 缺口⑱：按需求评估 + 优先级 + 高优先级即时提示
  // =========================================================================

  /** 按单条需求评估（需求即项目：按 projectId 聚合该需求全部阶段的产物质量记录）。 */
  async evaluateRequirement(requirementId: string): Promise<RequirementEvaluation> {
    const id = requirementId.trim();
    if (id === '') throw new Error('requirementId 不能为空');
    return buildRequirementEvaluation(id, this.byRequirement.get(id) ?? []);
  }

  /** 全部有记录需求的评估（requirementId 升序，确定性输出；供「list 全部评估」）。 */
  async listEvaluations(): Promise<RequirementEvaluation[]> {
    const ids = [...this.byRequirement.keys()].sort();
    const out: RequirementEvaluation[] = [];
    for (const id of ids) {
      out.push(buildRequirementEvaluation(id, this.byRequirement.get(id) ?? []));
    }
    return out;
  }

  /** 高优先级问题即时呈现：返回 priority=high 的评估（供使用者判断要不要优化）。 */
  async listHighPriority(): Promise<RequirementEvaluation[]> {
    const all = await this.listEvaluations();
    return all.filter((e) => e.priority === 'high');
  }

  // =========================================================================
  // 缺口⑲：AI 提建议 → 人 review → 改规则 + 经验入库
  // =========================================================================

  /**
   * 人 review 后的优化决策：
   *  - decision=approve：把该需求的评估建议写入知识库（writer.writeBack，经验入库）；
   *  - decision=reject：记录「已驳回」（不采纳，不写入）。
   * writer 为可选结构性写入器（组合根注入 KnowledgeLibrary.writeBack 的适配层）；
   * 未注入 / 无建议 / 写入失败 → applied=false + note，**旁路**不抛（质量档案哲学）。
   */
  async submitOptimization(
    requirementId: string,
    decision: OptimizationDecision,
    writer?: LearningKnowledgeWriter,
  ): Promise<OptimizationDecisionRecord> {
    const id = requirementId.trim();
    if (id === '') throw new Error('requirementId 不能为空');
    if (decision !== 'approve' && decision !== 'reject') {
      throw new Error(`decision 必须是 approve / reject，收到: ${String(decision)}`);
    }
    const at = new Date().toISOString();

    if (decision === 'reject') {
      const record: OptimizationDecisionRecord = {
        requirementId: id,
        decision,
        at,
        applied: false,
        writtenCount: 0,
        note: '已驳回：该需求的优化建议不采纳',
      };
      this.optimizationLog.push(record);
      return record;
    }

    // approve：经验入库。改规则（L1/L2/L3 规则清单）留 TODO ——
    // TODO(规则引擎接线)：改规则 = 把评估建议落成 L1 脚本（JSON Schema）/ L2 规则（OPA/grep）/
    //   L3 LLM 提示词变更；需 orc-gate 规则清单与 prompt-library 提供 update API 后在此接线，
    //   集成阶段完成（当前仅经验入库，规则修改待规则引擎入口就绪）。
    const evaluation = buildRequirementEvaluation(id, this.byRequirement.get(id) ?? []);
    if (evaluation.suggestions.length === 0) {
      const record: OptimizationDecisionRecord = {
        requirementId: id,
        decision,
        at,
        applied: false,
        writtenCount: 0,
        note: '该需求无优化建议，未写入知识库',
      };
      this.optimizationLog.push(record);
      return record;
    }
    if (writer === undefined) {
      const record: OptimizationDecisionRecord = {
        requirementId: id,
        decision,
        at,
        applied: false,
        writtenCount: 0,
        note: '未注入知识库写入器，经验未入库',
      };
      this.optimizationLog.push(record);
      return record;
    }

    try {
      await writer.writeBack({
        title: `需求 ${id} 质量优化建议（经验）`,
        content: evaluation.suggestions.join('\n'),
        space: 'dlc-learning',
        sourceRef: `requirement:${id}`,
        type: 'experience',
        tags: ['learning-loop', 'quality-optimization'],
        confidence: 0.8,
      });
      const record: OptimizationDecisionRecord = {
        requirementId: id,
        decision,
        at,
        applied: true,
        writtenCount: 1,
        note: '经验已入库（knowledgeLibrary.writeBack）',
      };
      this.optimizationLog.push(record);
      return record;
    } catch (err) {
      // 旁路哲学：知识库写入失败响亮记日志但不抛，决策记录 applied=false 可回溯
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[quality-archive] 经验入库失败（requirement=${id}）: ${msg}`);
      const record: OptimizationDecisionRecord = {
        requirementId: id,
        decision,
        at,
        applied: false,
        writtenCount: 0,
        note: `经验入库失败: ${msg}`,
      };
      this.optimizationLog.push(record);
      return record;
    }
  }

  /** 人 review 决策日志（append-only 审计，供回溯 approve/reject 记录）。 */
  async listOptimizationDecisions(): Promise<OptimizationDecisionRecord[]> {
    return [...this.optimizationLog];
  }
}

/**
 * Postgres 质量档案（TODO）：MVP 只做内存实现 + 本 SQL 占位，不接真实 Postgres。
 * 集成阶段接线：
 *   1) ensureQualitySchema(pool) 幂等执行 src/sql/001-quality-archive.sql
 *      （CREATE TABLE IF NOT EXISTS quality_archive，append-only，旁路写入）；
 *   2) PostgresQualityArchive implements QualityArchive：
 *      - recordArtifactQuality → INSERT（失败只记日志不抛，与内存版同为旁路）；
 *      - summarizeSince → SELECT ... WHERE timestamp >= $1 GROUP BY stage_id
 *        聚合 done/blocked/failed + AVG(bhs_score)，suggestions 复用 generateQualitySuggestions；
 *      - 学习闭环（缺口⑱⑲）：evaluateRequirement/listHighPriority/submitOptimization 同表
 *        按需求聚合（需求即项目：project_id 即 requirement_id），复用
 *        buildRequirementEvaluation / determineRequirementPriority；经验入库经 KnowledgeLibrary。
 */
export async function ensureQualitySchema(_pool: import('pg').Pool): Promise<void> {
  // TODO(Postgres)：幂等执行 src/sql/001-quality-archive.sql（见上方接线说明）。
  // MVP 不落真实 DDL，留空占位——避免未接线的 DDL 假执行。
  return;
}

export const PACKAGE_NAME = '@dlc/quality-archive';
export const PACKAGE_VERSION = '0.1.0';
