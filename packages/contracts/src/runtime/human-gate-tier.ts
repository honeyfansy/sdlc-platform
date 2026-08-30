/**
 * 契约#4 人工 Gate 三档分级（WBS 4.3）— tier 判定纯函数（可执行契约语义）
 *
 * 三档语义（HumanGateConfig.tier，schema 枚举 auto/conditional/boundary）：
 *   - auto        自动：仅预设规则常规出口（工具 NEEDS_REVIEW）+ 10% 抽检兜底；
 *                  enabled=true 不强制人工。
 *   - conditional 条件暂停：高危出口（显式 blocking 或 test-case-review 阻断节点）才暂停。
 *   - boundary    边界必验：AI 产物首次进生产强制人工（enabled=true 即挂起）。
 *
 * 向后兼容：未标 tier 的 humanGate.enabled=true 保持原「强制人工」语义 = boundary 档。
 *
 * 放置于此（@dlc/contracts runtime）而非 orc-human 的原因：orc-flow 受 AT-1 约束只可
 * import @dlc/contracts + @dlc/contracts-internal，而判定逻辑须被 orc-flow / worker /
 * orc-config / orc-human 四方复用，故下沉到契约包作为可执行契约语义（同 assert-request-id）。
 */

import type { HumanGateConfig, StageResult } from '../generated/types.js';

/** 人工 Gate 三档（契约#4 HumanGateConfig.tier 枚举） */
export type HumanGateTier = 'auto' | 'conditional' | 'boundary';

/** 三档严格度（只严不松合并用）：boundary > conditional > auto */
export const HUMAN_GATE_TIER_STRICTNESS: Record<HumanGateTier, number> = {
  auto: 0,
  conditional: 1,
  boundary: 2,
};

/** 默认档 boundary（向后兼容：未标 tier 的 enabled=true 保持原「强制人工」语义） */
export const DEFAULT_HUMAN_GATE_TIER: HumanGateTier = 'boundary';

/**
 * 解析 humanGate 的三档 tier；未配置 tier 时回退默认 boundary（向后兼容）。
 */
export function resolveHumanGateTier(humanGate: HumanGateConfig | undefined): HumanGateTier {
  return humanGate?.tier ?? DEFAULT_HUMAN_GATE_TIER;
}

/** 高危阻断节点：test-case-review（用例 review 默认阻断式，与 orc-human semanticBlockingDefault 对齐） */
export const HIGH_RISK_BLOCKING_NODES: ReadonlySet<string> = new Set(['test-case-review']);

export interface ShouldRequestHumanGateInput {
  /** 执行结果状态（StageResult.status） */
  resultStatus: StageResult['status'];
  /** 合并后的 StageConfig.humanGate */
  humanGate?: HumanGateConfig;
  /** 阶段 id（判定 test-case-review 高危阻断节点；也作 auto 抽检种子回退） */
  stageId?: string;
  /** auto 档 10% 抽检确定性种子（traceId）；缺省回退 stageId */
  traceId?: string;
}

/**
 * 三档判定「是否挂起人工把关」：
 *   - 工具 NEEDS_REVIEW → 任何档都拦（工具主动上报优先，不因 auto 档漏拦）。
 *   - enabled !== true → 不拦。
 *   - boundary → 拦（enabled 即强制）。
 *   - conditional → 高危出口（blocking 或 test-case-review 节点）才拦。
 *   - auto → 仅 10% 抽检兜底命中才拦（确定性采样）。
 */
export function shouldRequestHumanGate(input: ShouldRequestHumanGateInput): boolean {
  const { resultStatus, humanGate, stageId } = input;
  if (resultStatus === 'NEEDS_REVIEW') return true;
  if (humanGate?.enabled !== true) return false;
  switch (resolveHumanGateTier(humanGate)) {
    case 'auto':
      return sampleHumanGate(input.traceId ?? stageId);
    case 'conditional':
      return humanGate.blocking === true || HIGH_RISK_BLOCKING_NODES.has(stageId ?? '');
    case 'boundary':
    default:
      return true;
  }
}

/**
 * auto 档 10% 抽检确定性采样：FNV-1a 哈希种子取模，命中率 rate（默认 0.1）。
 * 同一种子恒定命中/不命中（确定性，测试可构造命中/不命中种子）。
 */
export function sampleHumanGate(seed: string | undefined, rate = 0.1): boolean {
  const s = seed ?? '';
  let h = 2166136261 >>> 0; // FNV-1a offset basis
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return (h % 1000) / 1000 < rate;
}
