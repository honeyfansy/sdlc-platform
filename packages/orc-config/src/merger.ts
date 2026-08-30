/**
 * M-ORC-05 — 三层配置合并核心（F-1001 / F-1002 / F-1003）。
 *
 * - 常规配置（产物类型 / 提示词 / 人工把关）：就近覆盖 project > team > global > 阶段库默认。
 * - 门禁配置（F-1002 只严不松）：
 *   - L1 规范 schema 为全局底线（上层不得替换，替换视为降严被拒绝；加严请走 L2 规则）；
 *   - L2 规则取并集（只增不减，语义上无法降严）；
 *   - L3 模式可 shadow→block 升级、不可回退（block→shadow 降严被拒绝），evaluatorRef 就近覆盖。
 */
import type { GateConfig, HumanGateConfig } from '@dlc/contracts';
import { HUMAN_GATE_TIER_STRICTNESS, type HumanGateTier } from '@dlc/contracts';
import { ConfigError } from './errors.js';

const MODE_STRICTNESS: Record<'shadow' | 'block', number> = { shadow: 0, block: 1 };

function dedupe(items: string[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

/**
 * 组合"全局底线"门禁（F-1001）：global 模板声明优先，未声明字段回退阶段库默认；
 * L2 规则取阶段库默认 ∪ global 声明的并集（全局底线 = 平台地板 + 全局加严）。
 */
export function composeGlobalBaselineGate(
  libDefault: GateConfig | undefined,
  globalGate: GateConfig | undefined,
): GateConfig {
  const baseline: GateConfig = {};
  const l1Schema = globalGate?.l1?.schema?.trim() || libDefault?.l1?.schema;
  if (l1Schema !== undefined && l1Schema !== '') baseline.l1 = { schema: l1Schema };
  const rules = dedupe([...(libDefault?.l2?.rules ?? []), ...(globalGate?.l2?.rules ?? [])]);
  if (rules.length > 0) baseline.l2 = { rules };
  if (globalGate?.l3) {
    baseline.l3 = { evaluatorRef: globalGate.l3.evaluatorRef, mode: globalGate.l3.mode };
  } else if (libDefault?.l3) {
    baseline.l3 = { evaluatorRef: libDefault.l3.evaluatorRef, mode: libDefault.l3.mode };
  }
  return baseline;
}

/**
 * 只严不松合并（F-1002）：overrides 按 team→project 顺序叠在 baseline（全局底线）上。
 * 任一上层尝试降严（L1 schema 替换 / L3 block→shadow）→ 抛 ConfigError(GATE_RELAXATION)。
 */
export function strictMergeGates(
  baseline: GateConfig,
  overrides: readonly (GateConfig | undefined)[],
): GateConfig {
  let l1Schema: string | undefined = baseline.l1?.schema;
  const l2Rules: string[] = [...(baseline.l2?.rules ?? [])];
  let l3: GateConfig['l3'] = baseline.l3 === undefined ? undefined : { ...baseline.l3 };

  for (const gate of overrides) {
    if (!gate) continue;

    // L1：全局底线 schema 不可替换
    if (gate.l1?.schema !== undefined && gate.l1.schema !== '') {
      if (l1Schema === undefined) {
        l1Schema = gate.l1.schema;
      } else if (l1Schema !== gate.l1.schema) {
        throw new ConfigError(
          'GATE_RELAXATION',
          `门禁降严被拒绝：L1 规范 schema 已锁定为 "${l1Schema}"，上层试图替换为 "${gate.l1.schema}"。` +
            'L1 规范 schema 为全局底线，如需加严请通过 L2 规则。',
        );
      }
    }

    // L2：规则并集（只增不减）
    for (const rule of gate.l2?.rules ?? []) {
      if (!l2Rules.includes(rule)) l2Rules.push(rule);
    }

    // L3：shadow→block 可升级，block→shadow 降严被拒
    if (gate.l3) {
      if (l3 === undefined) {
        l3 = { evaluatorRef: gate.l3.evaluatorRef, mode: gate.l3.mode };
      } else {
        const currentStrict = MODE_STRICTNESS[l3.mode];
        const nextStrict = MODE_STRICTNESS[gate.l3.mode];
        if (nextStrict < currentStrict) {
          throw new ConfigError(
            'GATE_RELAXATION',
            `门禁降严被拒绝：L3 模式已锁定为 ${l3.mode}（evaluator=${l3.evaluatorRef}），` +
              `上层试图回退为 ${gate.l3.mode}。L3 只可 shadow→block 升级，不可回退。`,
          );
        }
        // 同级或升级：evaluatorRef 就近覆盖（上层为准）
        l3 = { evaluatorRef: gate.l3.evaluatorRef, mode: gate.l3.mode };
      }
    }
  }

  const merged: GateConfig = {};
  if (l1Schema !== undefined && l1Schema !== '') merged.l1 = { schema: l1Schema };
  if (l2Rules.length > 0) merged.l2 = { rules: l2Rules };
  if (l3 !== undefined) merged.l3 = l3;
  return merged;
}

/**
 * 人工把关配置合并：常规字段就近覆盖（layers 按 global→team→project 顺序，后者优先），
 * undefined 字段透传不做覆盖。
 *
 * 例外：`tier`（三档分级）走「只严不松」——取所有层 strictness 最大档
 * （boundary > conditional > auto），上层（project/team）不能把全局底线降严
 * （与 F-1002 门禁只严不松同精神；auto=仅抽检 < conditional=高危出口 < boundary=边界必验）。
 */
export function mergeHumanGate(
  layers: readonly (HumanGateConfig | undefined)[],
): HumanGateConfig | undefined {
  const out: Partial<HumanGateConfig> = {};
  let has = false;
  let tier: HumanGateTier | undefined;
  for (const layer of layers) {
    if (!layer) continue;
    for (const key of Object.keys(layer) as (keyof HumanGateConfig)[]) {
      if (key === 'tier') {
        // tier 只严不松：取 strictness 最大档（上层不可降严）。
        const candidate = layer.tier;
        if (
          candidate !== undefined &&
          (tier === undefined || HUMAN_GATE_TIER_STRICTNESS[candidate] > HUMAN_GATE_TIER_STRICTNESS[tier])
        ) {
          tier = candidate;
        }
        has = true;
        continue;
      }
      const value = layer[key];
      if (value !== undefined) {
        (out as Record<keyof HumanGateConfig, unknown>)[key] = value;
        has = true;
      }
    }
  }
  if (tier !== undefined) out.tier = tier;
  return has ? (out as HumanGateConfig) : undefined;
}
