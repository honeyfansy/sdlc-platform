/**
 * @dlc/orc-gate — M-ORC-02 门禁编排：L2 规则检查（确定性，挂载点 A）+ based_on 漂移检测。
 *
 * 语义（v0.3 §契约#2/#3）：
 * - driftCheck：based_on（产物头部登记的输入版本快照）落后于上游最新版本 → stale，
 *   发现 stale 不允许进入下游（L2 规则 / 编排层流转检查直接阻断，不是 L3 软标记）
 * - L2 确定性规则（规则字符串 → 违规列表，纯函数）：
 *     required-artifact-types:<t1>,<t2>   必需产物类型齐备
 *     based-on-key:<key>                  每个产物的 based_on 必须含该键
 *     checksum-present                    每个产物 checksum 非空
 *     drift-check                         产物 based_on 与上游 stageInputs 版本对齐（stale 即违规）
 *   未知规则 = 违规（门禁只严不松 F-1002，避免静默降严）
 *
 * 注意：L2 只出判定（passed/violations），不写 StageState、不做状态转移（AT-3）。
 */

import type { ArtifactRef } from '@dlc/contracts';
import type { DriftCheckInput, DriftCheckResult } from '@dlc/contracts-internal';
import type { L2Result, L2RuleInput } from './types.js';

/** driftCheck 纯函数实际所需的最小输入（接缝 DriftCheckInput 的超集） */
export type DriftCheckCore = Pick<DriftCheckInput, 'basedOn' | 'upstreamLatest'>;

/**
 * based_on 漂移检测：basedOn[key] 与 upstreamLatest[key] 同时存在且不等 → 该键 stale。
 * 语义（最小、确定）：任何与上游最新版本不一致的登记值都视为落后；
 * “based_on 漏登记上游键”不属于漂移（属登记缺失，由 L2 规则 based-on-key 覆盖）。
 */
export function driftCheck(input: DriftCheckCore): DriftCheckResult {
  const staleKeys: string[] = [];
  for (const [key, value] of Object.entries(input.basedOn)) {
    const latest = input.upstreamLatest[key];
    if (latest !== undefined && latest !== value) {
      staleKeys.push(key);
    }
  }
  return { stale: staleKeys.length > 0, staleKeys };
}

/** 从上游产物引用推导 upstreamLatest（key = artifactId，value = version） */
function deriveUpstreamLatest(stageInputs: ArtifactRef[]): Record<string, string> {
  const latest: Record<string, string> = {};
  for (const a of stageInputs) {
    latest[a.artifactId] = a.version;
  }
  return latest;
}

/** 拆规则字符串：'required-artifact-types:req-doc,arch-doc' → ['required-artifact-types', 'req-doc,arch-doc'] */
function splitRule(rule: string): [string, string | undefined] {
  const idx = rule.indexOf(':');
  if (idx === -1) return [rule, undefined];
  return [rule.slice(0, idx), rule.slice(idx + 1)];
}

/**
 * L2 确定性规则求值：纯函数，同一输入 → 同一 violations。
 * 无规则 → 通过（空违规）；规则为空字符串被 mergeGateConfigs 过滤，此处防御性跳过。
 */
export function runL2(input: L2RuleInput): L2Result {
  const violations: string[] = [];
  const { artifacts, stageInputs, rules } = input;

  for (const rule of rules) {
    const [id, param] = splitRule(rule);
    switch (id) {
      case 'required-artifact-types': {
        const types = (param ?? '')
          .split(',')
          .map((t) => t.trim())
          .filter((t) => t.length > 0);
        if (types.length === 0) {
          violations.push(`规则 '${rule}': 缺少参数（必需产物类型列表）`);
          break;
        }
        const present = new Set<string>(artifacts.map((a) => a.type));
        for (const t of types) {
          if (!present.has(t)) violations.push(`缺少必需产物类型 '${t}'`);
        }
        break;
      }
      case 'based-on-key': {
        const key = (param ?? '').trim();
        if (key.length === 0) {
          violations.push(`规则 '${rule}': 缺少参数（based_on 键名）`);
          break;
        }
        for (const a of artifacts) {
          if (!(key in (a.metaHeader.based_on ?? {}))) {
            violations.push(`产物 '${a.artifactId}' based_on 缺少键 '${key}'`);
          }
        }
        break;
      }
      case 'checksum-present': {
        for (const a of artifacts) {
          if (typeof a.checksum !== 'string' || a.checksum.length === 0) {
            violations.push(`产物 '${a.artifactId}' checksum 为空`);
          }
        }
        break;
      }
      case 'drift-check': {
        const upstreamLatest = deriveUpstreamLatest(stageInputs);
        for (const a of artifacts) {
          const res = driftCheck({ basedOn: a.metaHeader.based_on ?? {}, upstreamLatest });
          if (res.stale) {
            violations.push(`产物 '${a.artifactId}' based_on 落后于上游最新版本: ${res.staleKeys.join(', ')}`);
          }
        }
        break;
      }
      default:
        violations.push(`未知 L2 规则 '${rule}'（门禁只严不松，拒绝静默降严）`);
    }
  }

  return { passed: violations.length === 0, violations };
}
