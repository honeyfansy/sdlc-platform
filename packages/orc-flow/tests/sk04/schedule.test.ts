/**
 * 双时点调度编排单测（SK-04 §3.4/§7.1）：T1 前置档（E2E/API/集成草案）+ T2 后置档（单元/集成细节）。
 * 覆盖：readiness 门（复用 FlowTemplateInterpreter）、R4（T1 禁止单元档）、R5（单元断言符号存在性）、
 * 生成计划对账、承诺登记（单元档 pending-post）、双时点覆盖率、V1 串行全流程、工具经注入 mock 调用。
 */
import { describe, expect, it } from 'vitest';
import { evaluateT1Readiness, evaluateT2Readiness, planT1, planT2, Sk04Scheduler } from '../../src/sk04/schedule.js';
import { classifyTier } from '../../src/sk04/tier-classifier.js';
import type { BatchManifest } from '../../src/sk04/types.js';
import {
  FIXED_NOW,
  failedResult,
  makeCase,
  manifestResult,
  plainSuccessResult,
  scenario,
  ScriptedExecutor,
  stageState,
} from './helpers.js';

const PROJECT = 'proj-sk04';

/** 占位 v1（runSchedule 会以真实 T1 产物覆盖，仅用于满足 T2 输入类型）。 */
function stubV1(): BatchManifest {
  return {
    batch: 'v1',
    cases: [],
    commitments: [],
    coverage: { scope: 'front', coveredACs: [], frozenACs: [], rate: 0, gate: 0.8, meetsGate: false },
    generatedAt: FIXED_NOW,
  };
}

function t1Input(overrides: Partial<Parameters<Sk04Scheduler['runT1']>[0]> = {}) {
  return {
    projectId: PROJECT,
    basedOn: { req_rev: 'v3', arch_rev: 'v2', strategy_rev: 'v1' },
    reqState: stageState('done'),
    archState: stageState('done'),
    strategyState: stageState('skipped'),
    frozenACs: ['REQ-001', 'REQ-002', 'REQ-003', 'REQ-004'],
    scenarios: [
      scenario('S-E2E', ['REQ-001'], 'e2e'),
      scenario('S-API', ['REQ-002'], 'api-contract'),
      scenario('S-INT', ['REQ-003'], 'integration'),
      scenario('S-UNIT', ['REQ-004'], 'unit'),
    ],
    upstreamArtifacts: [],
    ...overrides,
  };
}

function t2Input(v1: BatchManifest, overrides: Partial<Parameters<Sk04Scheduler['runT2']>[0]> = {}) {
  return {
    projectId: PROJECT,
    basedOn: { req_rev: 'v3', arch_rev: 'v2', strategy_rev: 'v1' },
    devState: stageState('done'),
    devArtifacts: [],
    devSymbols: ['computeTotal', 'applyDiscount'],
    frozenACs: ['REQ-001', 'REQ-002', 'REQ-003', 'REQ-004'],
    scenarios: t1Input().scenarios,
    v1,
    upstreamArtifacts: [],
    ...overrides,
  };
}

function makeScheduler(script: Map<string, ReturnType<typeof manifestResult>>): {
  scheduler: Sk04Scheduler;
  executor: ScriptedExecutor;
} {
  const executor = new ScriptedExecutor(script);
  const sched = new Sk04Scheduler({ executor, now: () => FIXED_NOW });
  return { scheduler: sched, executor };
}

describe('SK-04 双时点调度：readiness 门（复用 FlowTemplateInterpreter.isStageReady）', () => {
  it('T1 门：requirement+architecture done + 策略跳过（optional any 边）→ 就绪', () => {
    const verdict = evaluateT1Readiness({
      requirement: stageState('done'),
      architecture: stageState('done'),
      strategy: stageState('skipped'),
    });
    expect(verdict.ready).toBe(true);
  });

  it('T1 门：策略 done 同样就绪（§3.1：策略已裁决）', () => {
    const verdict = evaluateT1Readiness({
      requirement: stageState('done'),
      architecture: stageState('done'),
      strategy: stageState('done'),
    });
    expect(verdict.ready).toBe(true);
  });

  it('T1 门：requirement 未完成 → 不就绪，并给出原因', () => {
    const verdict = evaluateT1Readiness({ requirement: stageState('pending'), architecture: stageState('done') });
    expect(verdict.ready).toBe(false);
    expect(verdict.reasons.length).toBeGreaterThan(0);
  });

  it('T2 门：develop done → 就绪；develop pending → 不就绪（dependsOn 边 develop→T2）', () => {
    expect(evaluateT2Readiness(stageState('done')).ready).toBe(true);
    const pending = evaluateT2Readiness(stageState('pending'));
    expect(pending.ready).toBe(false);
    expect(pending.reasons.length).toBeGreaterThan(0);
  });
});

describe('SK-04 双时点调度：T1 前置档', () => {
  it('T1 产出前置档（E2E/API/集成草案），不含单元档；单元档承诺 pending-post（R4 产物侧）', async () => {
    const { scheduler, executor } = makeScheduler(
      new Map([
        [
          'sk04:t1',
          manifestResult('v1', [
            makeCase('v1', 'S-E2E', 'e2e'),
            makeCase('v1', 'S-API', 'api-contract'),
            makeCase('v1', 'S-INT', 'integration'),
          ]),
        ],
      ]),
    );
    const result = await scheduler.runT1(t1Input());
    expect(result.ok).toBe(true);
    const manifest = result.manifest;
    expect(manifest).toBeDefined();
    expect(manifest?.batch).toBe('v1');
    expect(manifest?.cases.map((c) => c.tier).sort()).toEqual(['api-contract', 'e2e', 'integration']);
    // 承诺登记：单元档 pending-post，其余 draft
    const unitEntry = manifest?.commitments.find((e) => e.tier === 'unit');
    expect(unitEntry?.status).toBe('pending-post');
    expect(unitEntry?.promise).toBe('post');
    expect(manifest?.commitments.filter((e) => e.status === 'draft')).toHaveLength(3);
    // 前置档覆盖率（scope=front）：3/4 冻结 AC 被前置档映射
    expect(manifest?.coverage.scope).toBe('front');
    expect(manifest?.coverage.rate).toBeCloseTo(0.75);
    // 工具调用上下文
    expect(executor.calls[0]?.ctx.goalRef).toBe('sk04:t1');
    expect(executor.calls[0]?.ctx.stageId).toBe('test-case');
  });

  it('T1 readiness 未通过（requirement pending）→ ok=false，不调用工具', async () => {
    const { scheduler, executor } = makeScheduler(new Map());
    const result = await scheduler.runT1(t1Input({ reqState: stageState('pending') }));
    expect(result.ok).toBe(false);
    expect(result.reasons?.length).toBeGreaterThan(0);
    expect(executor.calls).toHaveLength(0);
  });

  it('T1 拒绝工具产出的单元档用例（R4 阻断，防幻觉伪覆盖）', async () => {
    const { scheduler } = makeScheduler(
      new Map([
        [
          'sk04:t1',
          manifestResult('v1', [
            makeCase('v1', 'S-E2E', 'e2e'),
            makeCase('v1', 'S-UNIT', 'unit'), // 幻觉：T1 产出单元档
          ]),
        ],
      ]),
    );
    const result = await scheduler.runT1(t1Input());
    expect(result.ok).toBe(false);
    expect(result.reasons?.some((r) => r.includes('R4') || r.includes('单元档'))).toBe(true);
  });

  it('T1 拒绝计划外用例（生成计划完整性对账）', async () => {
    const { scheduler } = makeScheduler(
      new Map([
        ['sk04:t1', manifestResult('v1', [makeCase('v1', 'S-E2E', 'e2e'), makeCase('v1', 'S-GHOST', 'integration')])],
      ]),
    );
    const result = await scheduler.runT1(t1Input());
    expect(result.ok).toBe(false);
    expect(result.reasons?.some((r) => r.includes('不在生成计划内'))).toBe(true);
  });

  it('T1 工具产物缺用例清单载体（无 sk04:json: uri）→ ok=false', async () => {
    const { scheduler } = makeScheduler(new Map([['sk04:t1', plainSuccessResult()]]));
    const result = await scheduler.runT1(t1Input());
    expect(result.ok).toBe(false);
    expect(result.reasons?.some((r) => r.includes('sk04 用例清单'))).toBe(true);
  });

  it('T1 工具执行失败 → ok=false 并透传原因', async () => {
    const { scheduler } = makeScheduler(new Map([['sk04:t1', failedResult('EXEC_FAILED', '边车异常')]]));
    const result = await scheduler.runT1(t1Input());
    expect(result.ok).toBe(false);
    expect(result.reasons?.some((r) => r.includes('T1 工具执行未成功'))).toBe(true);
  });

  it('T1 工具返回错误批次（非 v1）→ ok=false', async () => {
    const { scheduler } = makeScheduler(
      new Map([['sk04:t1', manifestResult('v2', [makeCase('v2', 'S-E2E', 'e2e')])]]),
    );
    const result = await scheduler.runT1(t1Input());
    expect(result.ok).toBe(false);
    expect(result.reasons?.some((r) => r.includes('期望 batch=v1'))).toBe(true);
  });
});

describe('SK-04 双时点调度：T2 后置档', () => {
  it('T2 产出单元 + 集成细节，合并入用例集 v2；unit 承诺 pending-post → draft（§3.4）', async () => {
    const { scheduler } = makeScheduler(
      new Map([
        [
          'sk04:t1',
          manifestResult('v1', [
            makeCase('v1', 'S-E2E', 'e2e'),
            makeCase('v1', 'S-API', 'api-contract'),
            makeCase('v1', 'S-INT', 'integration'),
          ]),
        ],
        [
          'sk04:t2',
          manifestResult('v2', [
            makeCase('v2', 'S-UNIT', 'unit', ['computeTotal', 'applyDiscount']),
            makeCase('v2', 'S-INT', 'integration'),
          ]),
        ],
      ]),
    );
    const t1 = await scheduler.runT1(t1Input());
    expect(t1.ok).toBe(true);
    const t2 = await scheduler.runT2(t2Input(t1.manifest as BatchManifest));
    expect(t2.ok).toBe(true);
    const manifest = t2.manifest;
    expect(manifest?.batch).toBe('v2');
    // v2 = v1 用例 + 单元/集成细节用例
    expect(manifest?.cases).toHaveLength(5);
    expect(manifest?.cases.filter((c) => c.tier === 'unit')).toHaveLength(1);
    expect(manifest?.cases.filter((c) => c.batch === 'v2')).toHaveLength(2);
    // 承诺更新：unit → draft；覆盖率为 total 口径
    const unitEntry = manifest?.commitments.find((e) => e.tier === 'unit');
    expect(unitEntry?.status).toBe('draft');
    expect(manifest?.coverage.scope).toBe('total');
    expect(manifest?.coverage.rate).toBeCloseTo(1); // 4/4 冻结 AC 全部映射
  });

  it('T2 develop 未完成 → ok=false', async () => {
    const { scheduler } = makeScheduler(new Map());
    const v1 = (await scheduler.runT1(t1Input())).manifest as BatchManifest;
    const result = await scheduler.runT2(t2Input(v1, { devState: stageState('in-progress') }));
    expect(result.ok).toBe(false);
  });

  it('T2 单元用例断言引用不存在于 develop 产物的符号 → R5 阻断（§4.4 规则 1）', async () => {
    const { scheduler } = makeScheduler(
      new Map([
        [
          'sk04:t1',
          manifestResult('v1', [
            makeCase('v1', 'S-E2E', 'e2e'),
            makeCase('v1', 'S-API', 'api-contract'),
            makeCase('v1', 'S-INT', 'integration'),
          ]),
        ],
        [
          'sk04:t2',
          manifestResult('v2', [
            makeCase('v2', 'S-INT', 'integration'),
            makeCase('v2', 'S-UNIT', 'unit', ['computeTotal', 'nonexistentSymbol']),
          ]),
        ],
      ]),
    );
    const t1 = await scheduler.runT1(t1Input());
    const t2 = await scheduler.runT2(t2Input(t1.manifest as BatchManifest));
    expect(t2.ok).toBe(false);
    expect(t2.reasons?.some((r) => r.includes('R5') || r.includes('不存在于 dev 产物'))).toBe(true);
  });

  it('T2 生成计划只含单元与集成细节（planT2）', () => {
    const classified = t1Input().scenarios.map((s) => ({ scenario: s, verdict: classifyTier(s) }));
    const plan = planT2(classified);
    expect(plan.map((p) => p.kind).sort()).toEqual(['integration-detail', 'unit']);
    expect(planT1(classified).map((p) => p.kind).sort()).toEqual(['front', 'front', 'integration-draft']);
  });
});

describe('SK-04 双时点调度：V1 串行全流程', () => {
  it('runSchedule：T1 → T2 串行，产出 v1 + v2（§3.4）', async () => {
    const { scheduler, executor } = makeScheduler(
      new Map([
        [
          'sk04:t1',
          manifestResult('v1', [
            makeCase('v1', 'S-E2E', 'e2e'),
            makeCase('v1', 'S-API', 'api-contract'),
            makeCase('v1', 'S-INT', 'integration'),
          ]),
        ],
        [
          'sk04:t2',
          manifestResult('v2', [
            makeCase('v2', 'S-UNIT', 'unit', ['computeTotal']),
            makeCase('v2', 'S-INT', 'integration'),
          ]),
        ],
      ]),
    );
    const result = await scheduler.runSchedule({ t1: t1Input(), t2: t2Input(stubV1()) });
    expect(result.ok).toBe(true);
    expect(result.v1?.batch).toBe('v1');
    expect(result.v2?.batch).toBe('v2');
    // v2 合并包含 v1 全部用例（V1 串行先行不返工）
    for (const c of result.v1?.cases ?? []) {
      expect(result.v2?.cases.some((x) => x.caseId === c.caseId)).toBe(true);
    }
    expect(executor.calls.map((c) => c.ctx.goalRef)).toEqual(['sk04:t1', 'sk04:t2']);
  });

  it('runSchedule：T1 失败即中止，不进入 T2', async () => {
    const { scheduler, executor } = makeScheduler(
      new Map([
        [
          'sk04:t1',
          manifestResult('v1', [makeCase('v1', 'S-E2E', 'e2e'), makeCase('v1', 'S-UNIT', 'unit')]),
        ],
      ]),
    );
    const result = await scheduler.runSchedule({ t1: t1Input(), t2: t2Input(stubV1()) });
    expect(result.ok).toBe(false);
    expect(executor.calls.filter((c) => c.ctx.goalRef === 'sk04:t2')).toHaveLength(0);
  });
});
