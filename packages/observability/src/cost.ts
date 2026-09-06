/**
 * M-XCUT-01 观测横切 — 成本治理闭环（B4：F-701~F-704）
 *
 * 在 P7 已有 token 计数（sumTokens / tokensByTrace / costByTrace）基础上扩展：
 * - F-701 费用记录   recordTokenCost：token → { tokens, costUsd }（单位成本可配，默认 env
 *                   DLC_TOKEN_COST_USD_PER_1K，缺省用常量占位 DEFAULT_TOKEN_COST_USD_PER_1K）。
 * - F-702 成本归因   attributeCost：按 traceId 归因（TraceEvent 无 projectId 字段，P7 已知 TODO；
 *                   projectId/stageId 维度留扩展点），返回 Record<traceId, {tokens, costUsd}>。
 * - F-703 软阈值提醒 checkSoftThreshold：累计花费 ≥ 软阈值 → { breach, message }；
 *                   软阈值默认 = 硬阈值 × 0.8（SOFT_THRESHOLD_RATIO，见 softLimitFromHard / CostGovernor）。
 * - F-704 硬阈值暂停 checkHardThreshold：累计花费 ≥ 硬阈值 → 产出 PauseCommand（@dlc/contracts-internal），
 *                   未超支返回 null。**只产出命令，不执行暂停**（执行经 orc-flow 状态守卫，AT-3）。
 * - CostGovernor：可注入 unitCost/软硬阈值的最小状态组合器，串起"记录→归因→阈值判定→暂停命令"。
 *
 * 旁路原则：成本治理是观测旁路 —— 只观测 + 建议 + 产出暂停命令，不直接改流程状态。
 */
import type { TraceEvent } from '@dlc/contracts';
import type { PauseCommand } from '@dlc/contracts-internal';

/** 累加全部事件的 token 数（无 metrics.tokens 按 0） */
export function sumTokens(events: TraceEvent[]): number {
  return events.reduce((acc, event) => acc + (event.metrics?.tokens ?? 0), 0);
}

/** 按 traceId 汇总 token 数 */
export function tokensByTrace(events: TraceEvent[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const event of events) {
    out[event.traceId] = (out[event.traceId] ?? 0) + (event.metrics?.tokens ?? 0);
  }
  return out;
}

/** 按 stageId 汇总 token 数（阶段→人归因的中间层） */
export function tokensByStage(events: TraceEvent[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const event of events) {
    const stageId = event.stageId ?? '(unknown)';
    out[stageId] = (out[stageId] ?? 0) + (event.metrics?.tokens ?? 0);
  }
  return out;
}

/**
 * 按「人」（阶段负责人）汇总 token 数：tokensByStage → stageOwnerMap（stageId → 负责人用户名）归到人；
 * 未映射的阶段归 '(unassigned)'。这是 token 统计到人粒度的落点（阶段划分到人，token 按阶段负责人归因）。
 */
export function tokensByPerson(
  events: TraceEvent[],
  stageOwnerMap: Record<string, string>,
): Record<string, number> {
  const byStage = tokensByStage(events);
  const out: Record<string, number> = {};
  for (const [stageId, tokens] of Object.entries(byStage)) {
    const owner = stageOwnerMap[stageId] ?? '(unassigned)';
    out[owner] = (out[owner] ?? 0) + tokens;
  }
  return out;
}

/**
 * 按「团队」汇总 token 数：TraceEvent.projectId → projectIdToTeam（需求所属团队）归到团队；
 * 未挂团队 / 无 projectId 的事件归 '(未归团队)'（孤儿桶常驻，防漏账）。token 按团队归因的落点。
 */
export function tokensByTeam(
  events: TraceEvent[],
  projectIdToTeam: Record<string, string>,
): Record<string, number> {
  const ORPHAN = '(未归团队)';
  const out: Record<string, number> = {};
  for (const event of events) {
    const tokens = event.metrics?.tokens ?? 0;
    const team = event.projectId ? (projectIdToTeam[event.projectId] ?? ORPHAN) : ORPHAN;
    out[team] = (out[team] ?? 0) + tokens;
  }
  return out;
}

export interface CostBreakdown {
  traceId: string;
  tokens: number;
  /** 估算成本 USD（pricePerMToken = 每百万 token 单价） */
  estimatedCostUsd: number;
}

export function costByTrace(events: TraceEvent[], pricePerMToken: number): CostBreakdown[] {
  const byTrace = tokensByTrace(events);
  return Object.entries(byTrace).map(([traceId, tokens]) => ({
    traceId,
    tokens,
    estimatedCostUsd: (tokens / 1_000_000) * pricePerMToken,
  }));
}

// ===========================================================================
// F-701 费用记录
// ===========================================================================

/** 缺省单位成本占位（USD / 千 token）。真实模型定价留集成阶段按模型注入。 */
export const DEFAULT_TOKEN_COST_USD_PER_1K = 0.002;

/**
 * 解析单位成本（USD/千 token）：
 * 优先 env `DLC_TOKEN_COST_USD_PER_1K`；缺失 / 空 / 非数字 / 负数回落占位常量。
 * 每次调用现读 env，便于测试注入与运行期配置（与 OTLP endpoint 等旁路配置同风格）。
 */
export function resolveUnitCostUsdPer1k(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DLC_TOKEN_COST_USD_PER_1K;
  if (raw === undefined || raw.trim() === '') return DEFAULT_TOKEN_COST_USD_PER_1K;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_TOKEN_COST_USD_PER_1K;
}

/** F-701 费用记录：token 数 + 换算后的成本 USD（单位成本可配，缺省 env/占位常量） */
export interface TokenCostRecord {
  tokens: number;
  costUsd: number;
}

/** token → 费用（costUsd = tokens / 1000 × unitCostUsdPer1k；非法 token 数按 0） */
export function recordTokenCost(
  tokens: number,
  unitCostUsdPer1k: number = resolveUnitCostUsdPer1k(),
): TokenCostRecord {
  const safeTokens = Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
  return { tokens: safeTokens, costUsd: (safeTokens / 1000) * unitCostUsdPer1k };
}

// ===========================================================================
// F-702 成本归因
// ===========================================================================

/** 单 trace 成本归因记录 */
export interface TraceCostRecord {
  tokens: number;
  costUsd: number;
}

/**
 * F-702 成本归因：按 traceId 汇总 "钱花在哪"。
 *
 * 注意：TraceEvent 无 projectId 字段（P7 已知 TODO，见 cost.md / REPORT.md），MVP 只按 traceId 归因；
 * projectId / stageId 维度为扩展点 —— 待 contracts 补字段后，可在本函数外层按 trace 挂靠
 * projectId/stageId 再做聚合（此处仅返回 traceId → {tokens, costUsd}）。
 */
export function attributeCost(
  events: TraceEvent[],
  unitCostUsdPer1k: number = resolveUnitCostUsdPer1k(),
): Record<string, TraceCostRecord> {
  const out: Record<string, TraceCostRecord> = {};
  for (const [traceId, tokens] of Object.entries(tokensByTrace(events))) {
    out[traceId] = recordTokenCost(tokens, unitCostUsdPer1k);
  }
  return out;
}

// ===========================================================================
// F-703 软阈值提醒
// ===========================================================================

/** 软阈值默认比例：软阈值 = 硬阈值 × 0.8 */
export const SOFT_THRESHOLD_RATIO = 0.8;

/** 由硬阈值推导默认软阈值（软阈值默认 = 硬阈值 × 0.8） */
export function softLimitFromHard(hardLimitUsd: number): number {
  return hardLimitUsd * SOFT_THRESHOLD_RATIO;
}

export interface SoftThresholdResult {
  /** true = 累计花费 ≥ 软阈值（接近预算，应通知） */
  breach: boolean;
  /** 提醒文案（仅 breach 时给出） */
  message?: string;
}

/** F-703 软阈值提醒：接近预算时通知（纯函数；通知去重/渠道属集成阶段） */
export function checkSoftThreshold(accruedUsd: number, softLimitUsd: number): SoftThresholdResult {
  if (accruedUsd >= softLimitUsd) {
    return {
      breach: true,
      message: `soft budget threshold reached: accrued $${accruedUsd.toFixed(4)} >= soft limit $${softLimitUsd.toFixed(4)}`,
    };
  }
  return { breach: false };
}

// ===========================================================================
// F-704 硬阈值自动暂停
// ===========================================================================

/** 硬阈值判定上下文：暂停命令要落在哪个项目/阶段（单任务粒度，F-704） */
export interface HardThresholdContext {
  projectId: string;
  stageId: string;
}

/**
 * F-704 硬阈值自动暂停：累计花费 ≥ 硬阈值 → 产出 PauseCommand（{projectId, stageId, action:'pause', reason}），
 * 未超支返回 null。
 *
 * **只产出命令，不执行暂停**：PauseCommand 属 @dlc/contracts-internal 的 FlowEngine 干预命令（I-09），
 * 执行经 orc-flow 状态守卫（AT-3 状态机唯一属主）；本旁路只建议，不改流程状态。
 */
export function checkHardThreshold(
  accruedUsd: number,
  hardLimitUsd: number,
  ctx: HardThresholdContext,
): PauseCommand | null {
  if (accruedUsd >= hardLimitUsd) {
    return {
      projectId: ctx.projectId,
      stageId: ctx.stageId,
      action: 'pause',
      reason: `hard budget exceeded: accrued $${accruedUsd.toFixed(4)} >= hard limit $${hardLimitUsd.toFixed(4)}`,
    };
  }
  return null;
}

// ===========================================================================
// CostGovernor：组合 F-701~F-704（纯函数 + 最小累计状态）
// ===========================================================================

export interface CostGovernorOptions {
  /** 单位成本（USD/千 token）；缺省 = env DLC_TOKEN_COST_USD_PER_1K，再缺省占位常量 */
  unitCostUsdPer1k?: number;
  /** 硬阈值（USD）；缺省 = 不配置硬阈值（pauseCommand 恒 null，需显式给值才启用 F-704） */
  hardLimitUsd?: number;
  /** 软阈值（USD）；缺省 = hardLimitUsd × 0.8（未配 hardLimit 则不触发 F-703 提醒） */
  softLimitUsd?: number;
}

export interface CostGovernorResult {
  /** 本批 token 数（F-701 记录） */
  tokens: number;
  /** 本批成本 USD（F-701 记录） */
  costUsd: number;
  /** 累计 token（自构造 / reset 以来；F-703/704 判定基数） */
  accruedTokens: number;
  /** 累计成本 USD（自构造 / reset 以来） */
  accruedUsd: number;
  /** F-702 本批按 traceId 归因 */
  byTrace: Record<string, TraceCostRecord>;
  /** F-703 软阈值判定（基于累计成本） */
  soft: SoftThresholdResult;
  /** F-704 硬阈值超支产出的暂停命令（未超支 / 未配置硬阈值 = null）；只产出不执行 */
  pauseCommand: PauseCommand | null;
}

/**
 * 成本治理组合器：注入 unitCost / 软硬阈值，每批 evaluate 走
 * 记录（F-701）→ 归因（F-702）→ 软阈值提醒（F-703）→ 硬阈值暂停命令（F-704）。
 *
 * 最小状态：仅累计 accruedTokens / accruedUsd（跨批 "单任务粒度超支" 判定需要）。
 * 注意：同批事件重复 evaluate 会计入两次累计（幂等/去重由集成阶段与事件流语义对齐）。
 */
export class CostGovernor {
  private readonly unitCostUsdPer1k: number;
  private readonly hardLimitUsd: number | undefined;
  private readonly softLimitUsd: number | undefined;
  private accruedTokens = 0;
  private accruedUsd = 0;

  constructor(options: CostGovernorOptions = {}) {
    this.unitCostUsdPer1k = options.unitCostUsdPer1k ?? resolveUnitCostUsdPer1k();
    this.hardLimitUsd = options.hardLimitUsd;
    this.softLimitUsd =
      options.softLimitUsd ??
      (options.hardLimitUsd !== undefined ? softLimitFromHard(options.hardLimitUsd) : undefined);
  }

  /** 评估一批事件：记录 → 归因 → 软阈值提醒 → 硬阈值暂停命令 */
  evaluate(events: TraceEvent[], ctx: HardThresholdContext): CostGovernorResult {
    const record = recordTokenCost(sumTokens(events), this.unitCostUsdPer1k);
    this.accruedTokens += record.tokens;
    this.accruedUsd += record.costUsd;

    const byTrace = attributeCost(events, this.unitCostUsdPer1k);
    const soft =
      this.softLimitUsd !== undefined
        ? checkSoftThreshold(this.accruedUsd, this.softLimitUsd)
        : { breach: false };
    const pauseCommand =
      this.hardLimitUsd !== undefined ? checkHardThreshold(this.accruedUsd, this.hardLimitUsd, ctx) : null;

    return {
      tokens: record.tokens,
      costUsd: record.costUsd,
      accruedTokens: this.accruedTokens,
      accruedUsd: this.accruedUsd,
      byTrace,
      soft,
      pauseCommand,
    };
  }

  /** 重置累计（新任务 / 新评估周期起点） */
  reset(): void {
    this.accruedTokens = 0;
    this.accruedUsd = 0;
  }
}
