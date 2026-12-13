/**
 * @dlc/orc-gate — M-ORC-02 门禁编排：GateConfig[] 归并（只严不松 F-1002）+ based_on 汇总。
 *
 * 配置的读取/合并/锁定归 orc-config（AT-2，本包不得 import orc-config）；
 * 这里只做“已下发 StageConfig.gates 数组 → 本链可执行的有效配置”的纯函数归并，
 * 不读配置库、不查模板。
 */

import type { ArtifactRef, GateConfig } from '@dlc/contracts';
import type { EffectiveGateConfig, GateMode } from './types.js';

/** 档位严格度排序（越大越严）：多源合并取最严，降严被拒绝（与 L3 shadow→block 同一口径） */
const MODE_RANK: Record<GateMode, number> = {
  'audit-only': 0,
  relaxed: 1,
  standard: 2,
  strict: 3,
};

/** 归并档位：数组内任一源声明更严档位则以更严者为准；全缺省 → undefined（按 standard 执行） */
export function mergeGateMode(gates: GateConfig[] | undefined): GateMode | undefined {
  let picked: GateMode | undefined;
  for (const g of gates ?? []) {
    if (g.mode === undefined) continue;
    if (picked === undefined || MODE_RANK[g.mode] > MODE_RANK[picked]) picked = g.mode;
  }
  return picked;
}

/**
 * 归并 GateConfig[]（project>team>global 三层合并后下发，门禁只严不松 F-1002）：
 * - l1.schema：取第一个非空（逐层校验/加严由配置层负责，本链只消费）
 * - l2.rules：并集去重（规则只会加严，不会因覆盖而丢失）
 * - l3：evaluatorRef 取第一个；mode 取最严 —— 任一源为 block 则整体 block，不可回退 shadow
 *   （v0.3 §契约#3：shadow→block 升级路径是配置化变更，降严被拒绝）
 */
export function mergeGateConfigs(gates: GateConfig[] | undefined): EffectiveGateConfig {
  const rules = new Set<string>();
  let schema: string | undefined;
  let evaluatorRef: string | undefined;
  let mode: 'shadow' | 'block' | undefined;

  for (const g of gates ?? []) {
    if (g.l1?.schema) {
      if (schema === undefined) schema = g.l1.schema;
    }
    for (const r of g.l2?.rules ?? []) {
      if (r.trim().length > 0) rules.add(r.trim());
    }
    if (g.l3) {
      if (evaluatorRef === undefined) evaluatorRef = g.l3.evaluatorRef;
      const m = g.l3.mode ?? 'shadow'; // 缺省 shadow（F-402 首期默认）
      mode = mode === undefined ? m : mode === 'block' || m === 'block' ? 'block' : 'shadow';
    }
  }

  const eff: EffectiveGateConfig = { l2: { rules: [...rules] } };
  const gateMode = mergeGateMode(gates ?? []);
  if (gateMode !== undefined) eff.mode = gateMode;
  if (schema !== undefined) eff.l1 = { schema };
  if (evaluatorRef !== undefined) {
    eff.l3 = { evaluatorRef, mode: mode ?? 'shadow' };
  }
  return eff;
}

/** 汇总多产物 based_on 为评估可见的输入版本快照（后写覆盖先写，与 based_on 对齐） */
export function mergeBasedOn(artifacts: ArtifactRef[]): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const a of artifacts) {
    for (const [k, v] of Object.entries(a.metaHeader.based_on ?? {})) {
      merged[k] = v;
    }
  }
  return merged;
}
