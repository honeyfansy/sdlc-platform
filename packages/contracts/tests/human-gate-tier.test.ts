/**
 * 契约#4 人工 Gate 三档分级（WBS 4.3）单测 — tier 判定纯函数（可执行契约语义）。
 * 覆盖：
 *  - resolveHumanGateTier：未标 tier 回退 boundary（向后兼容）
 *  - shouldRequestHumanGate：三档判定 + NEEDS_REVIEW 任何档都拦 + enabled=false 不拦
 *  - sampleHumanGate：auto 档 10% 抽检确定性采样（同种子恒定）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_HUMAN_GATE_TIER,
  HUMAN_GATE_TIER_STRICTNESS,
  resolveHumanGateTier,
  sampleHumanGate,
  shouldRequestHumanGate,
} from '../src/runtime/human-gate-tier.ts';
import type { HumanGateConfig } from '../src/generated/types.ts';

const boundary: HumanGateConfig = { enabled: true, tier: 'boundary' };
const conditional: HumanGateConfig = { enabled: true, tier: 'conditional' };
const auto: HumanGateConfig = { enabled: true, tier: 'auto' };

test('resolveHumanGateTier：未标 tier 回退 boundary（向后兼容）', () => {
  assert.equal(resolveHumanGateTier(undefined), 'boundary');
  assert.equal(resolveHumanGateTier({ enabled: true }), 'boundary');
  assert.equal(resolveHumanGateTier(boundary), 'boundary');
  assert.equal(DEFAULT_HUMAN_GATE_TIER, 'boundary');
});

test('HUMAN_GATE_TIER_STRICTNESS：boundary > conditional > auto（只严不松合并用）', () => {
  assert.equal(HUMAN_GATE_TIER_STRICTNESS.boundary, 2);
  assert.equal(HUMAN_GATE_TIER_STRICTNESS.conditional, 1);
  assert.equal(HUMAN_GATE_TIER_STRICTNESS.auto, 0);
});

test('shouldRequestHumanGate：NEEDS_REVIEW 任何档都拦（工具主动上报优先）', () => {
  assert.equal(shouldRequestHumanGate({ resultStatus: 'NEEDS_REVIEW', humanGate: auto }), true);
  assert.equal(shouldRequestHumanGate({ resultStatus: 'NEEDS_REVIEW', humanGate: conditional }), true);
  assert.equal(shouldRequestHumanGate({ resultStatus: 'NEEDS_REVIEW', humanGate: boundary }), true);
  // 未开启也拦（工具上报优先于 enabled）
  assert.equal(shouldRequestHumanGate({ resultStatus: 'NEEDS_REVIEW', humanGate: { enabled: false } }), true);
});

test('shouldRequestHumanGate：enabled=false 且非 NEEDS_REVIEW → 不拦', () => {
  assert.equal(shouldRequestHumanGate({ resultStatus: 'SUCCESS', humanGate: { enabled: false } }), false);
  assert.equal(shouldRequestHumanGate({ resultStatus: 'SUCCESS', humanGate: undefined }), false);
});

test('shouldRequestHumanGate：boundary 档 enabled 即强制人工', () => {
  assert.equal(shouldRequestHumanGate({ resultStatus: 'SUCCESS', humanGate: boundary }), true);
  // 未标 tier（默认 boundary）也强制
  assert.equal(shouldRequestHumanGate({ resultStatus: 'SUCCESS', humanGate: { enabled: true } }), true);
});

test('shouldRequestHumanGate：conditional 档仅高危出口（blocking 或 test-case-review）才拦', () => {
  // 普通节点非高危 → 不拦
  assert.equal(
    shouldRequestHumanGate({ resultStatus: 'SUCCESS', humanGate: conditional, stageId: 'develop' }),
    false,
  );
  // 显式 blocking → 拦
  assert.equal(
    shouldRequestHumanGate({ resultStatus: 'SUCCESS', humanGate: { ...conditional, blocking: true }, stageId: 'develop' }),
    true,
  );
  // test-case-review 阻断节点 → 拦
  assert.equal(
    shouldRequestHumanGate({ resultStatus: 'SUCCESS', humanGate: conditional, stageId: 'test-case-review' }),
    true,
  );
});

test('shouldRequestHumanGate：auto 档仅 10% 抽检兜底（确定性采样命中）', () => {
  // 构造命中种子的 traceId：暴力找 1000 个候选里命中 sampleHumanGate 的第一个（命中率 10%，必有）
  let hitSeed: string | undefined;
  for (let i = 0; i < 1000; i += 1) {
    if (sampleHumanGate(`seed-${i}`)) {
      hitSeed = `seed-${i}`;
      break;
    }
  }
  assert.ok(hitSeed !== undefined, '10% 采样应有命中种子');
  assert.equal(
    shouldRequestHumanGate({ resultStatus: 'SUCCESS', humanGate: auto, traceId: hitSeed }),
    true,
  );
  // 未命中种子 → 不拦
  assert.equal(
    shouldRequestHumanGate({ resultStatus: 'SUCCESS', humanGate: auto, traceId: 'seed-0-any-unhit-guard' }),
    sampleHumanGate('seed-0-any-unhit-guard'),
  );
});

test('sampleHumanGate：确定性（同一种子恒定）+ 缺省回退 stageId', () => {
  assert.equal(sampleHumanGate('abc'), sampleHumanGate('abc'));
  // traceId 缺省回退 stageId
  const viaTraceId = shouldRequestHumanGate({ resultStatus: 'SUCCESS', humanGate: auto, traceId: 'x' });
  const viaStageId = shouldRequestHumanGate({ resultStatus: 'SUCCESS', humanGate: auto, stageId: 'x' });
  assert.equal(viaTraceId, viaStageId);
});
