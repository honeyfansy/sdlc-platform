/**
 * SK-04 承诺登记表（纯函数 + 校验）—— 对齐《SK04-用例粒度档位设计-v1.md》§2.2。
 *
 * 对照表（§2.1）以机器可读"承诺登记表"形态随 test-case 产物输出：
 *  - `promise=pre`（E2E/API）：L1 检查该档用例在 dev 完成前已登记为 ready（R2）；
 *  - `promise=draft-pre-post`（集成）：草案前置（场景清单+契约引用）、dev 后补细节转 ready；
 *  - `promise=post`（单元）：登记即承诺"dev 完成后补齐"，dev 完成前 status 恒为 pending-post（不算未兑现）。
 *
 * 默认映射（§2.1/§2.2）：
 *  - e2e/api-contract → promise=pre、requires_impl=false、初始 status=draft；
 *  - integration      → promise=draft-pre-post、requires_impl=true、初始 status=draft；
 *  - unit             → promise=post、requires_impl=true、初始 status=pending-post。
 *
 * 覆盖率口径（§5.2/§5.3 修订）：分子 = 已被映射覆盖的冻结 AC；分母 = 冻结 AC 全集；
 * 前置档 cov_front（scope='front'，T1 判定）与总 cov_total（scope='total'，T2 汇合点判定），门禁线默认 0.8（§5.4）。
 */
import type {
  CandidateScenario,
  ClassifiedScenario,
  CommitmentEntry,
  CommitmentStatus,
  CoverageReport,
  PromiseKind,
  Tier,
} from './types.js';

/** 档位 → 默认 promise（§2.1 对照表）。 */
export const TIER_TO_PROMISE: Readonly<Record<Tier, PromiseKind>> = {
  e2e: 'pre',
  'api-contract': 'pre',
  integration: 'draft-pre-post',
  unit: 'post',
};

/** 档位 → 是否依赖开发实现（§1.2 依赖开发实现列）。 */
export const TIER_TO_REQUIRES_IMPL: Readonly<Record<Tier, boolean>> = {
  e2e: false,
  'api-contract': false,
  integration: true,
  unit: true,
};

/** 前置档（E2E/API）：架构后、开发前生成，严格不依赖开发实现（§3.1/§4.2）。 */
export function isFrontTier(tier: Tier): boolean {
  return tier === 'e2e' || tier === 'api-contract';
}

/** 草案-后补档（集成）：契约骨架前置、行为细节后补（§3.3）。 */
export function isDraftPrePostTier(tier: Tier): boolean {
  return tier === 'integration';
}

/** 后置档（单元）：本质依赖实现，必须 dev 完成后生成（§3.2/§4.4 防幻觉伪覆盖）。 */
export function isPostTier(tier: Tier): boolean {
  return tier === 'unit';
}

/** 是否为前置承诺（R2 检查对象）。 */
export function isPrePromise(promise: PromiseKind): boolean {
  return promise === 'pre';
}

/** 档位默认 promise（§2.2 默认映射）。 */
export function defaultPromiseFor(tier: Tier): PromiseKind {
  return TIER_TO_PROMISE[tier];
}

/** 档位默认 requires_impl（§1.2）。 */
export function defaultRequiresImpl(tier: Tier): boolean {
  return TIER_TO_REQUIRES_IMPL[tier];
}

/** 档位默认初始 status：单元档 = pending-post（dev 完成前恒为待补状态，不算未兑现）；其余 = draft。 */
export function defaultStatusFor(tier: Tier): CommitmentStatus {
  return tier === 'unit' ? 'pending-post' : 'draft';
}

/** 登记表条目创建输入（promise/requires_impl/status 缺省按档位默认映射）。 */
export interface CreateCommitmentInput {
  tier: Tier;
  contractRef: string;
  mappedReqIds: string[];
  generatedAt: string;
  promise?: PromiseKind;
  requiresImpl?: boolean;
  status?: CommitmentStatus;
  reviewedAt?: string | null;
}

/** 创建承诺登记表条目（应用档位默认映射）。 */
export function createCommitment(input: CreateCommitmentInput): CommitmentEntry {
  return {
    tier: input.tier,
    promise: input.promise ?? defaultPromiseFor(input.tier),
    requires_impl: input.requiresImpl ?? defaultRequiresImpl(input.tier),
    contract_ref: input.contractRef,
    mapped_req_ids: input.mappedReqIds,
    status: input.status ?? defaultStatusFor(input.tier),
    generated_at: input.generatedAt,
    reviewed_at: input.reviewedAt ?? null,
  };
}

/** 由候选场景 + 裁决档位创建登记条目（contract_ref 缺省回退到首个需求 ID / 场景 ID）。 */
export function createCommitmentForScenario(
  scenario: CandidateScenario,
  tier: Tier,
  now: string,
): CommitmentEntry {
  return createCommitment({
    tier,
    contractRef: scenario.contractRef ?? scenario.reqIds[0] ?? scenario.id,
    mappedReqIds: scenario.reqIds,
    generatedAt: now,
  });
}

/** 由已分类场景清单生成承诺登记表（T1 登记全部档位承诺；单元档自动 pending-post）。 */
export function buildCommitmentRegistry(classified: ClassifiedScenario[], now: string): CommitmentEntry[] {
  return classified.map(({ scenario, verdict }) => createCommitmentForScenario(scenario, verdict.tier, now));
}

/**
 * T2 合并承诺登记表：以 v1 登记表为基准，按场景合并更新。
 *  - unit 条目：pending-post → draft（已生成），generated_at 更新；
 *  - integration 条目：细节已后补，generated_at 更新（status 保持 draft，独立 review 后转 ready，HITL）；
 *  - 其余（前置档）保持 v1 状态（reviewed/ready 不因 T2 重建而丢失）；
 *  - 场景匹配按顺序 index + 需求 ID 兜底（T1/T2 输入同一批场景时确定）。
 */
export function mergeCommitments(
  v1Entries: CommitmentEntry[],
  classified: ClassifiedScenario[],
  now: string,
): CommitmentEntry[] {
  return classified.map(({ scenario, verdict }, index) => {
    const existing = findEntry(v1Entries, scenario, index);
    if (existing === undefined) return createCommitmentForScenario(scenario, verdict.tier, now);
    if (verdict.tier === 'unit' && existing.status === 'pending-post') return markGenerated(existing, now);
    if (verdict.tier === 'integration' && existing.status !== 'reviewed' && existing.status !== 'ready') {
      return markGenerated(existing, now);
    }
    return existing;
  });
}

/** 在 v1 登记表中定位场景对应条目：先按 index（同一批场景顺序），再按需求 ID 交集兜底。 */
function findEntry(
  entries: CommitmentEntry[],
  scenario: CandidateScenario,
  index: number,
): CommitmentEntry | undefined {
  const direct = entries[index];
  if (direct !== undefined && direct.mapped_req_ids.some((id) => scenario.reqIds.includes(id))) {
    return direct;
  }
  return entries.find((e) => e.mapped_req_ids.some((id) => scenario.reqIds.includes(id)));
}

/** 状态流转：pending-post → draft（dev 完成后单元/集成细节已生成；§3.4 T2）。 */
export function markGenerated(entry: CommitmentEntry, now: string): CommitmentEntry {
  return {
    ...entry,
    status: entry.status === 'pending-post' ? 'draft' : entry.status,
    generated_at: now,
  };
}

/** 状态流转：→ reviewed（review 通过后写回 reviewed_at；§6.2 HITL 回写）。 */
export function markReviewed(entry: CommitmentEntry, reviewedAt: string): CommitmentEntry {
  return { ...entry, status: 'reviewed', reviewed_at: reviewedAt };
}

/** 状态流转：→ ready（review 通过且可进入测试）。 */
export function markReady(entry: CommitmentEntry, reviewedAt: string): CommitmentEntry {
  return { ...entry, status: 'ready', reviewed_at: reviewedAt };
}

// ---------------------------------------------------------------------------
// 校验（R1 的字段级实现）
// ---------------------------------------------------------------------------

const TIERS: ReadonlySet<string> = new Set(['e2e', 'api-contract', 'integration', 'unit']);
const PROMISES: ReadonlySet<string> = new Set(['pre', 'draft-pre-post', 'post']);
const STATUSES: ReadonlySet<string> = new Set(['draft', 'reviewed', 'ready', 'pending-post']);
/** ISO8601（UTC Z 或带时区偏移；缺毫秒亦可）。 */
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** 承诺登记表字段校验结果。 */
export interface CommitmentValidationResult {
  valid: boolean;
  errors: string[];
}

/**
 * 承诺登记表 schema 校验（R1 字段级实现，§2.2 字段全集）：
 *  - 全部必填字段存在且类型/枚举合法（tier/promise/requires_impl/contract_ref/mapped_req_ids/status/generated_at/reviewed_at）；
 *  - reviewed 状态关联：reviewed/ready 必须有 reviewed_at；draft/pending-post 必须为 null；
 *  - 可选 `strictPromiseMapping`：promise 必须与档位默认映射一致（§2.1 对照表）。
 */
export function validateCommitment(
  entry: CommitmentEntry,
  opts?: { strictPromiseMapping?: boolean },
): CommitmentValidationResult {
  const errors: string[] = [];
  if (!TIERS.has(entry.tier)) errors.push(`tier 非法: ${String(entry.tier)}`);
  if (!PROMISES.has(entry.promise)) errors.push(`promise 非法: ${String(entry.promise)}`);
  if (typeof entry.requires_impl !== 'boolean') errors.push('requires_impl 必须为 boolean');
  if (typeof entry.contract_ref !== 'string' || entry.contract_ref.length === 0) {
    errors.push('contract_ref 缺失（req 条目 ID / arch 契约段 ID）');
  }
  if (
    !Array.isArray(entry.mapped_req_ids) ||
    entry.mapped_req_ids.length === 0 ||
    entry.mapped_req_ids.some((id) => typeof id !== 'string' || id.length === 0)
  ) {
    errors.push('mapped_req_ids 必须为非空字符串数组');
  }
  if (!STATUSES.has(entry.status)) errors.push(`status 非法: ${String(entry.status)}`);
  if (!ISO_RE.test(entry.generated_at)) errors.push(`generated_at 必须为 ISO8601: ${entry.generated_at}`);
  if (entry.reviewed_at !== null && !ISO_RE.test(entry.reviewed_at)) {
    errors.push(`reviewed_at 必须为 ISO8601 或 null: ${String(entry.reviewed_at)}`);
  }
  if ((entry.status === 'reviewed' || entry.status === 'ready') && entry.reviewed_at === null) {
    errors.push(`status=${entry.status} 但 reviewed_at 为 null`);
  }
  if ((entry.status === 'draft' || entry.status === 'pending-post') && entry.reviewed_at !== null) {
    errors.push(`status=${entry.status} 但 reviewed_at 非 null`);
  }
  if (opts?.strictPromiseMapping === true && entry.promise !== defaultPromiseFor(entry.tier)) {
    errors.push(
      `promise 与档位默认映射不符: ${entry.tier} 应为 ${defaultPromiseFor(entry.tier)}，实际 ${entry.promise}`,
    );
  }
  return { valid: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------
// 覆盖率（§5.2/§5.3 双时点口径）
// ---------------------------------------------------------------------------

/** 覆盖率计算选项。 */
export interface CoverageOptions {
  /** 口径：'front'（前置档：E2E/API/集成草案，T1 判定）| 'total'（全档位，T2 汇合点判定）。默认 'total'。 */
  scope?: 'front' | 'total';
  /** 门禁线（默认 0.8 = 80%，§5.4 定案：目标 100%、门禁 80%）。 */
  gate?: number;
  /**
   * 仅统计已 review 通过的映射（默认 false）。MVP 未接 HITL，先按登记映射计；
   * 汇合点接入人工把关后切 true（§5.2：分子 = 已被 ≥1 条"已 review 通过"用例映射到的冻结 AC 数）。
   */
  reviewedOnly?: boolean;
}

/**
 * 计算覆盖率（纯函数）：分子 = 被纳入条目映射到的冻结 AC 数，分母 = 冻结 AC 总数。
 *  - scope='front'：只纳入 e2e/api-contract/integration（前置档，含集成草案场景级映射）；
 *  - scope='total'：纳入全部档位（单元档 T1 时 pending-post 被排除 → cov_total < 100% 为常态，§5.3）；
 *  - 未纳入的映射（pending-post / 非前置档 / 未 review）不计入分子。
 */
export function computeCoverage(
  entries: CommitmentEntry[],
  frozenACs: string[],
  opts: CoverageOptions = {},
): CoverageReport {
  const scope = opts.scope ?? 'total';
  const gate = opts.gate ?? 0.8;
  const reviewedOnly = opts.reviewedOnly ?? false;
  const frontTiers: ReadonlySet<Tier> = new Set(['e2e', 'api-contract', 'integration']);

  const included = entries.filter((e) => {
    if (scope === 'front' && !frontTiers.has(e.tier)) return false;
    if (reviewedOnly && e.status !== 'reviewed' && e.status !== 'ready') return false;
    if (!reviewedOnly && e.status === 'pending-post') return false;
    return true;
  });

  const covered = new Set<string>();
  for (const e of included) {
    for (const id of e.mapped_req_ids) {
      if (frozenACs.includes(id)) covered.add(id);
    }
  }
  const denominator = frozenACs.length;
  const rate = denominator === 0 ? 0 : covered.size / denominator;
  return {
    scope,
    coveredACs: [...covered].sort(),
    frozenACs: [...frozenACs].sort(),
    rate,
    gate,
    meetsGate: rate >= gate,
  };
}
