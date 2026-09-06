/**
 * B1 覆盖率门禁：L2 规则 ac-mapping-coverage 接入测试
 * （runL2 纯函数规则 + GateChainImpl.run 端到端 report-only 语义）。
 */

import { describe, expect, it } from 'vitest';
import { runL2, GateChainImpl } from '../src/index.js';
import type { AcBaseline, AcMapping } from '../src/index.js';
import { makeAcItem, makeBaseline, makeMapping } from './coverage-fixtures.js';
import {
  MemoryArtifactStore,
  MemoryObservability,
  makeArtifact,
  makeChainInput,
  makeStageConfig,
} from './memory.js';

/** 把基线与映射内容写入内存 ArtifactStore，返回对应产物引用 */
async function seedCoverageStore(
  store: MemoryArtifactStore,
  baseline: AcBaseline,
  mapping: AcMapping,
): Promise<{ baselineRef: ReturnType<typeof makeArtifact>; mappingRef: ReturnType<typeof makeArtifact> }> {
  const baselineRef = makeArtifact({
    artifactId: 'requirement-baseline',
    type: 'req-doc',
    stage: 'requirement',
    version: baseline.version,
  });
  const mappingRef = makeArtifact({ artifactId: 'tc-mapping', type: 'test-case', stage: 'test-case' });
  await store.put({ ref: baselineRef, content: JSON.stringify(baseline) });
  await store.put({ ref: mappingRef, content: JSON.stringify(mapping) });
  return { baselineRef, mappingRef };
}

describe('runL2 — ac-mapping-coverage 规则', () => {
  it('声明规则 + 输入齐备，覆盖率未达标 → passed=false / decision=flag（report-only）/ violations 含未覆盖清单', () => {
    const baseline = makeBaseline([makeAcItem({ id: 'AC-001' }), makeAcItem({ id: 'AC-002' })]);
    const mapping = makeMapping([{ testCaseId: 'TC-1', acIds: ['AC-001'], reviewed: true }]);
    const r = runL2({
      artifacts: [],
      stageInputs: [],
      rules: ['ac-mapping-coverage'],
      coverage: { baseline, mapping },
    });
    expect(r.passed).toBe(false);
    expect(r.decision).toBe('flag');
    expect(r.violations.join(';')).toContain('低于门禁线 80%');
    expect(r.violations.join(';')).toContain('[REQ-001] AC-002');
    expect(r.coverage?.covFront).toBe(1);
    expect(r.coverage?.covTotal).toBe(2);
    expect(r.coverage?.acVersion).toBe('ac-v1');
    expect(r.coverage?.percentage).toBe(50);
  });

  it('覆盖率达标 → passed=true / decision 为空 / coverage 汇总输出', () => {
    const baseline = makeBaseline([makeAcItem({ id: 'AC-001' })]);
    const mapping = makeMapping([{ testCaseId: 'TC-1', acIds: ['AC-001'], reviewed: true }]);
    const r = runL2({
      artifacts: [],
      stageInputs: [],
      rules: ['ac-mapping-coverage'],
      coverage: { baseline, mapping },
    });
    expect(r.passed).toBe(true);
    expect(r.decision).toBeUndefined();
    expect(r.violations).toEqual([]);
    expect(r.coverage?.percentage).toBe(100);
  });

  it('声明规则但无覆盖率输入 → 违规（只严不松，无法验证即不通过）', () => {
    const r = runL2({ artifacts: [], stageInputs: [], rules: ['ac-mapping-coverage'] });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toContain('缺少覆盖率输入');
    expect(r.coverage).toBeUndefined();
  });

  it('单用例映射超过上限 → 违规 + 该映射不计入分子', () => {
    const baseline = makeBaseline([
      makeAcItem({ id: 'AC-001' }),
      makeAcItem({ id: 'AC-002' }),
      makeAcItem({ id: 'AC-003' }),
      makeAcItem({ id: 'AC-004' }),
    ]);
    const mapping = makeMapping([
      { testCaseId: 'TC-1', acIds: ['AC-001', 'AC-002', 'AC-003', 'AC-004'], reviewed: true },
    ]);
    const r = runL2({
      artifacts: [],
      stageInputs: [],
      rules: ['ac-mapping-coverage'],
      coverage: { baseline, mapping },
    });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toContain("用例 'TC-1' 映射 4 个 AC，超过单用例上限 3");
    expect(r.coverage?.covFront).toBe(0);
  });

  it('规则参数 90,70 覆盖默认阈值（80% 覆盖在默认下达标、自定义下 flag）', () => {
    // 10 个 AC、3 条已 review 用例各映射 ≤3 个 → 覆盖 8/10 = 80%
    const baseline = makeBaseline(
      Array.from({ length: 10 }, (_, i) => makeAcItem({ id: `AC-00${i + 1}` })),
    );
    const mapping = makeMapping([
      { testCaseId: 'TC-1', acIds: ['AC-001', 'AC-002', 'AC-003'], reviewed: true },
      { testCaseId: 'TC-2', acIds: ['AC-004', 'AC-005', 'AC-006'], reviewed: true },
      { testCaseId: 'TC-3', acIds: ['AC-007', 'AC-008'], reviewed: true },
    ]);
    const base = { artifacts: [], stageInputs: [], coverage: { baseline, mapping } };

    const defaultGate = runL2({ ...base, rules: ['ac-mapping-coverage'] });
    expect(defaultGate.passed).toBe(true); // 80% ≥ 默认 80

    const strictGate = runL2({ ...base, rules: ['ac-mapping-coverage:90,70'] });
    expect(strictGate.decision).toBe('flag');
    expect(strictGate.violations.join(';')).toContain('低于门禁线 90%');
  });

  it('规则参数 block 尾参 → decision=block（V2 阻断模式）', () => {
    const baseline = makeBaseline([makeAcItem({ id: 'AC-001' }), makeAcItem({ id: 'AC-002' })]);
    const mapping = makeMapping([{ testCaseId: 'TC-1', acIds: ['AC-001'], reviewed: true }]);
    const r = runL2({
      artifacts: [],
      stageInputs: [],
      rules: ['ac-mapping-coverage:block'],
      coverage: { baseline, mapping },
    });
    expect(r.decision).toBe('block');
    expect(r.coverage?.percentage).toBe(50);
  });

  it('与现有规则共存：checksum-present 违规仍生效，覆盖率照常计算', () => {
    const baseline = makeBaseline([makeAcItem({ id: 'AC-001' })]);
    const mapping = makeMapping([{ testCaseId: 'TC-1', acIds: ['AC-001'], reviewed: true }]);
    const r = runL2({
      artifacts: [makeArtifact({ checksum: '' })],
      stageInputs: [],
      rules: ['checksum-present', 'ac-mapping-coverage'],
      coverage: { baseline, mapping },
    });
    expect(r.passed).toBe(false);
    expect(r.violations.join(';')).toContain('checksum 为空');
    expect(r.decision).toBeUndefined(); // 覆盖率达标 → 不注入 flag/block，普通违规由链默认 block
    expect(r.coverage?.covFront).toBe(1);
  });
});

describe('GateChainImpl.run — 声明 ac-mapping-coverage 的端到端门禁', () => {
  function makeChain(store = new MemoryArtifactStore()) {
    const obs = new MemoryObservability();
    const chain = new GateChainImpl({ artifactStore: store, observability: obs });
    return { chain, store, obs };
  }

  it('覆盖率未达标 → decision=flag（report-only 不阻断）/ decidedBy=l2，report.l2.coverage 含分子分母', async () => {
    const store = new MemoryArtifactStore();
    const { chain } = makeChain(store);
    const { baselineRef, mappingRef } = await seedCoverageStore(
      store,
      makeBaseline([makeAcItem({ id: 'AC-001' }), makeAcItem({ id: 'AC-002' })]),
      makeMapping([{ testCaseId: 'TC-1', acIds: ['AC-001'], reviewed: true }]),
    );

    const report = await chain.run(makeChainInput({
      stageConfig: makeStageConfig([{ l2: { rules: ['ac-mapping-coverage'] } }]),
      stageContext: {
        projectId: 'proj-p1',
        stageId: 'test-case',
        stageInputs: [baselineRef],
        traceId: 'trace-1',
      },
      artifacts: [mappingRef],
    }));

    expect(report.l1).toBeUndefined(); // 未配 L1 → 不跑 L1
    expect(report.decision).toBe('flag'); // report-only：最多 flag，不阻断
    expect(report.decidedBy).toBe('l2'); // 覆盖率是确定性 L2 检查
    expect(report.l2?.passed).toBe(false);
    expect(report.l2?.violations?.join(';')).toContain('低于门禁线 80%');
    expect(report.l2?.violations?.join(';')).toContain('[REQ-001] AC-002');
    const coverage = (report.l2 as { coverage?: { covFront: number; covTotal: number; percentage: number; acVersion: string } }).coverage;
    expect(coverage?.covFront).toBe(1);
    expect(coverage?.covTotal).toBe(2);
    expect(coverage?.percentage).toBe(50);
    expect(coverage?.acVersion).toBe('ac-v1');
  });

  it('覆盖率达标 → decision=pass / decidedBy=l2（无 L3 配置时由最后运行的确定性门禁放行）', async () => {
    const store = new MemoryArtifactStore();
    const { chain } = makeChain(store);
    const { baselineRef, mappingRef } = await seedCoverageStore(
      store,
      makeBaseline([makeAcItem({ id: 'AC-001' })]),
      makeMapping([{ testCaseId: 'TC-1', acIds: ['AC-001'], reviewed: true }]),
    );

    const report = await chain.run(makeChainInput({
      stageConfig: makeStageConfig([{ l2: { rules: ['ac-mapping-coverage'] } }]),
      stageContext: {
        projectId: 'proj-p1',
        stageId: 'test-case',
        stageInputs: [baselineRef],
        traceId: 'trace-1',
      },
      artifacts: [mappingRef],
    }));

    expect(report.decision).toBe('pass');
    expect(report.decidedBy).toBe('l2');
    expect(report.l2?.passed).toBe(true);
    expect((report.l2 as { coverage?: { covFront: number } }).coverage?.covFront).toBe(1);
  });

  it('声明规则但 ArtifactStore 无基线/映射内容 → flag（report-only，V1 不阻断）', async () => {
    const { chain } = makeChain(); // 空 store
    const report = await chain.run(makeChainInput({
      stageConfig: makeStageConfig([{ l2: { rules: ['ac-mapping-coverage'] } }]),
    }));
    expect(report.decision).toBe('flag'); // 覆盖率门禁 V1 report-only：缺少输入标红不阻断
    expect(report.decidedBy).toBe('l2');
    expect(report.l2?.violations?.join(';')).toContain('缺少覆盖率输入');
  });

  it('未声明该规则 → 不解析 store，普通规则行为不变（L2 通过）', async () => {
    const { chain, store } = makeChain();
    const report = await chain.run(makeChainInput({
      stageConfig: makeStageConfig([{ l2: { rules: ['checksum-present'] } }]),
    }));
    expect(report.decision).toBe('pass');
    expect(report.decidedBy).toBe('l2');
    expect(report.l2?.coverage).toBeUndefined();
    expect(store.store.size).toBe(0); // 未触发覆盖率输入解析
  });
});
