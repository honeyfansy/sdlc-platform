/**
 * @dlc/quality-archive — M-QA-01 产物质量档案（WBS 4.4：质量档案 + 学习闭环）。
 *
 * 职责：
 *  - 产物质量档案（BHS + 成败记录）：append-only 记录每次阶段终态（done/blocked/failed）
 *    的 BHS 行为健康分与成败原因，**旁路**写入（失败不阻断主流程，与 audit()/emit() 同风格）；
 *  - 轻量学习闭环（双周汇总）：summarizeSince 按阶段聚合成败 + BHS 均值 + 优化建议候选；
 *    学习对象是**规则**不是 AI 自身（L2 轻量版）——建议候选 → 人工批准 → 改 L2 规则/提示词。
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

function roundTo1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * 内存质量档案（MVP 缺省实现，重启不持久）：
 * Map<stageId, ArtifactQualityEntry[]> 存 append-only 记录；
 * summarizeSince 按 stage 聚合 done/blocked/failed + BHS 均值 + 优化建议候选。
 */
export class InMemoryQualityArchive implements QualityArchive {
  private readonly byStage = new Map<string, ArtifactQualityEntry[]>();

  async recordArtifactQuality(entry: ArtifactQualityEntry): Promise<void> {
    const list = this.byStage.get(entry.stageId) ?? [];
    list.push(entry);
    this.byStage.set(entry.stageId, list);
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
}

/**
 * Postgres 质量档案（TODO）：MVP 只做内存实现 + 本 SQL 占位，不接真实 Postgres。
 * 集成阶段接线：
 *   1) ensureQualitySchema(pool) 幂等执行 src/sql/001-quality-archive.sql
 *      （CREATE TABLE IF NOT EXISTS quality_archive，append-only，旁路写入）；
 *   2) PostgresQualityArchive implements QualityArchive：
 *      - recordArtifactQuality → INSERT（失败只记日志不抛，与内存版同为旁路）；
 *      - summarizeSince → SELECT ... WHERE timestamp >= $1 GROUP BY stage_id
 *        聚合 done/blocked/failed + AVG(bhs_score)，suggestions 复用 generateQualitySuggestions。
 */
export async function ensureQualitySchema(_pool: import('pg').Pool): Promise<void> {
  // TODO(Postgres)：幂等执行 src/sql/001-quality-archive.sql（见上方接线说明）。
  // MVP 不落真实 DDL，留空占位——避免未接线的 DDL 假执行。
  return;
}

export const PACKAGE_NAME = '@dlc/quality-archive';
export const PACKAGE_VERSION = '0.1.0';
