/**
 * GateChain 责任链验收测试（M-ORC-02 验收标准）：
 * 1. L1 不过短路（decidedBy=l1 且不跑 L2/L3）
 * 2. L2 不过短路（不跑 L3）
 * 3. L3 shadow → flag 不阻断
 * 4. L3 block → block
 * 5. driftCheck stale 检测（based_on 落后）
 * 6. GateReport 聚合 decision/decidedBy
 * 7. evidenceRef 生成（F-405 证据链）
 */

import { describe, expect, it } from 'vitest';
import type { L3Evaluation, L3Evaluator, L3EvaluationInput } from '../src/index.js';
import {
  GateChainImpl,
  evaluatorRegistryFrom,
  L3_RULES_REQUIREMENT_V1,
  RuleBasedL3Evaluator,
} from '../src/index.js';
import {
  MemoryArtifactStore,
  MemoryObservability,
  makeArtifact,
  makeChainInput,
  makeStageConfig,
} from './memory.js';

/** 断言 L3 不应被调用的间谍评估器（短路验证：一旦被调即失败） */
class MustNotRunEvaluator implements L3Evaluator {
  async evaluate(_input: L3EvaluationInput): Promise<L3Evaluation> {
    throw new Error('L3 不应在短路路径上运行');
  }
}

/**
 * 组装链：evaluator 缺省时不注入 → GateChainImpl 回退到 MockEvaluator（与生产默认一致）；
 * 短路用例显式传 MustNotRunEvaluator 断言 L3 不被调用。
 */
function makeChain(store = new MemoryArtifactStore(), evaluator?: L3Evaluator) {
  const obs = new MemoryObservability();
  const chain = new GateChainImpl({ artifactStore: store, observability: obs, l3Evaluator: evaluator });
  return { chain, store, obs };
}

describe('GateChainImpl.run — 责任链短路', () => {
  it('L1 不过 → decision=block / decidedBy=l1，且不跑 L2/L3', async () => {
    const { chain, store } = makeChain(new MemoryArtifactStore(), new MustNotRunEvaluator());
    const input = makeChainInput({
      // metaHeader 缺 based_on（L1 强制登记输入版本快照）
      artifacts: [
        makeArtifact(
          {},
          { based_on: undefined as unknown as Record<string, string> },
        ),
      ],
      // L1 配置了 schema（才触发 L1 校验，含 metaHeader 基础契约检查）；L2/L3 短路时都不该执行
      stageConfig: makeStageConfig([
        { l1: { schema: 'artifact-ref.schema.json' } },
        { l2: { rules: ['required-artifact-types:code'] } },
        { l3: { evaluatorRef: 'l3-evaluator/v1', mode: 'block' } },
      ]),
    });

    const report = await chain.run(input);

    expect(report.decision).toBe('block');
    expect(report.decidedBy).toBe('l1');
    expect(report.l1?.passed).toBe(false);
    expect(report.l1?.errors?.length).toBeGreaterThan(0);
    // 短路：L2/L3 明细不存在、无 evidence
    expect(report.l2).toBeUndefined();
    expect(report.l3).toBeUndefined();
    expect(report.evidenceRef).toBeUndefined();
    // 不跑 L3（间谍评估器一旦被调即抛错）
    expect(store.store.size).toBe(0);
  });

  it('L2 不过 → decision=block / decidedBy=l2，不跑 L3', async () => {
    const { chain, store } = makeChain(new MemoryArtifactStore(), new MustNotRunEvaluator());
    const input = makeChainInput({
      // L1 通过（合法产物），L2 规则要求 code 类型产物但本阶段只产出 test-case
      stageConfig: makeStageConfig([
        { l2: { rules: ['required-artifact-types:code'] } },
        { l3: { evaluatorRef: 'l3-evaluator/v1', mode: 'block' } },
      ]),
    });

    const report = await chain.run(input);

    expect(report.decision).toBe('block');
    expect(report.decidedBy).toBe('l2');
    expect(report.l1).toBeUndefined(); // 未配 L1 → 不跑 L1（不配就当没有）
    expect(report.l2?.passed).toBe(false);
    expect(report.l2?.violations?.join(';')).toContain("缺少必需产物类型 'code'");
    // 短路：L3 未跑、无 evidence
    expect(report.l3).toBeUndefined();
    expect(report.evidenceRef).toBeUndefined();
    expect(store.store.size).toBe(0);
  });

  it('L2 drift-check 规则：based_on 落后于上游 → block / decidedBy=l2', async () => {
    const { chain } = makeChain();
    const input = makeChainInput({
      stageConfig: makeStageConfig([{ l2: { rules: ['drift-check'] } }]),
      // 产物登记 based_on.requirement=REQ-001，上游最新 requirement 已到 v3
      artifacts: [makeArtifact({}, { based_on: { requirement: 'REQ-001' } })],
      stageContext: {
        projectId: 'proj-p1',
        stageId: 'test-case',
        stageInputs: [makeArtifact({ artifactId: 'requirement', type: 'req-doc', stage: 'requirement', version: 'v3' })],
        traceId: 'trace-1',
      },
    });

    const report = await chain.run(input);
    expect(report.decision).toBe('block');
    expect(report.decidedBy).toBe('l2');
    expect(report.l2?.violations?.join(';')).toContain('based_on 落后');
  });
});

describe('GateChainImpl.run — L3 shadow/block', () => {
  // stageInputs 含 requirement/architecture 两个输入，产物 based_on 为空 → MockEvaluator 必然 flag（score 45 < 60）
  function flaggedInput() {
    return makeChainInput({
      stageContext: {
        projectId: 'proj-p1',
        stageId: 'test-case',
        stageInputs: [
          makeArtifact({ artifactId: 'requirement', type: 'req-doc', stage: 'requirement' }),
          makeArtifact({ artifactId: 'architecture', type: 'arch-doc', stage: 'architecture' }),
        ],
        traceId: 'trace-1',
      },
      artifacts: [makeArtifact({}, { based_on: {} })],
    });
  }

  it('shadow 模式：L3 flag → decision=flag（不阻断），decidedBy=l3，evidenceRef 生成', async () => {
    const store = new MemoryArtifactStore();
    const { chain } = makeChain(store);
    const input = flaggedInput();
    input.stageConfig = makeStageConfig([
      { l3: { evaluatorRef: 'l3-evaluator/v1', mode: 'shadow' } },
    ]);

    const report = await chain.run(input);

    expect(report.decision).toBe('flag');
    expect(report.decidedBy).toBe('l3');
    expect(report.l1).toBeUndefined(); // 未配 L1 → 不跑 L1
    expect(report.l2?.passed).toBe(true);
    expect(report.l3?.flagged).toBe(true);
    expect(report.l3?.score).toBeLessThan(60);
    // evidenceRef 生成（F-405）
    expect(report.evidenceRef).toMatch(/^evidence\/l3\/test-case\/art-0001\/1\.json$/);
    expect(store.getContent(report.evidenceRef!)).toBeDefined();
  });

  it('shadow 模式：L3 未 flag → decision=pass', async () => {
    const { chain } = makeChain();
    const input = makeChainInput({
      stageConfig: makeStageConfig([{ l3: { evaluatorRef: 'l3-evaluator/v1', mode: 'shadow' } }]),
      // based_on 覆盖全部上游输入 → score 100 → 不 flag
      stageContext: {
        projectId: 'proj-p1',
        stageId: 'test-case',
        stageInputs: [
          makeArtifact({ artifactId: 'requirement', type: 'req-doc', stage: 'requirement' }),
          makeArtifact({ artifactId: 'architecture', type: 'arch-doc', stage: 'architecture' }),
        ],
        traceId: 'trace-1',
      },
    });

    const report = await chain.run(input);
    expect(report.decision).toBe('pass');
    expect(report.decidedBy).toBe('l3');
    expect(report.l3?.flagged).toBe(false);
  });

  it('block 模式：L3 flag → decision=block（阻断）', async () => {
    const { chain } = makeChain();
    const input = flaggedInput();
    input.stageConfig = makeStageConfig([
      { l3: { evaluatorRef: 'l3-evaluator/v1', mode: 'block' } },
    ]);

    const report = await chain.run(input);
    expect(report.decision).toBe('block');
    expect(report.decidedBy).toBe('l3');
    expect(report.l3?.flagged).toBe(true);
    // block 模式 L3 跑过 → 证据链仍在（F-405：拒绝信息可消费）
    expect(report.evidenceRef).toMatch(/^evidence\/l3\//);
  });

  it('无 L3 配置：L1/L2 过 → decision=pass / decidedBy=l2（最后运行的确定性门禁）', async () => {
    const { chain, store } = makeChain();
    const report = await chain.run(makeChainInput());

    expect(report.decision).toBe('pass');
    expect(report.decidedBy).toBe('l2');
    expect(report.l3).toBeUndefined();
    expect(report.evidenceRef).toBeUndefined();
    expect(store.store.size).toBe(0);
  });

  it('L3 评估器抛错：只严不松，shadow→flag / block→block', async () => {
    const throwing: L3Evaluator = {
      async evaluate(): Promise<L3Evaluation> {
        throw new Error('LLM 不可用');
      },
    };
    const { chain } = makeChain(new MemoryArtifactStore(), throwing);
    const input = makeChainInput({
      stageConfig: makeStageConfig([{ l3: { evaluatorRef: 'l3-evaluator/v1', mode: 'shadow' } }]),
    });
    const report = await chain.run(input);
    expect(report.decision).toBe('flag');
    expect(report.decidedBy).toBe('l3');

    const input2 = makeChainInput({
      stageConfig: makeStageConfig([{ l3: { evaluatorRef: 'l3-evaluator/v1', mode: 'block' } }]),
    });
    const report2 = await chain.run(input2);
    expect(report2.decision).toBe('block');
    expect(report2.decidedBy).toBe('l3');
  });
});

describe('GateChainImpl.run — GateReport 聚合（唯一汇聚点）', () => {
  it('全过 + shadow pass：l1/l2/l3 明细齐全 + decision/decidedBy/evidenceRef', async () => {
    const store = new MemoryArtifactStore();
    const { chain } = makeChain(store);
    const input = makeChainInput({
      stageConfig: makeStageConfig([
        { l1: { schema: 'artifact-ref.schema.json' } },
        { l2: { rules: ['checksum-present', 'based-on-key:requirement'] } },
        { l3: { evaluatorRef: 'l3-evaluator/v2', mode: 'shadow' } },
      ]),
      stageContext: {
        projectId: 'proj-p1',
        stageId: 'test-case',
        stageInputs: [
          makeArtifact({ artifactId: 'requirement', type: 'req-doc', stage: 'requirement' }),
          makeArtifact({ artifactId: 'architecture', type: 'arch-doc', stage: 'architecture' }),
        ],
        traceId: 'trace-1',
      },
    });

    const report = await chain.run(input);

    // 聚合：三层明细
    expect(report.l1).toEqual({ passed: true, errors: [] });
    expect(report.l2).toEqual({ passed: true, violations: [] });
    expect(report.l3?.score).toBe(100);
    expect(report.l3?.risk).toBe('low');
    expect(report.l3?.flagged).toBe(false);
    expect(report.decision).toBe('pass');
    expect(report.decidedBy).toBe('l3');
    // 证据链
    expect(report.evidenceRef).toMatch(/^evidence\/l3\/test-case\/art-0001\/1\.json$/);
    const evidence = JSON.parse(store.getContent(report.evidenceRef!)!);
    expect(evidence.evaluatorRef).toBe('l3-evaluator/v2');
    expect(evidence.model).toBeDefined();
    expect(evidence.promptVersion).toBeDefined();
    expect(evidence.inputs).toEqual({ requirement: 'REQ-001', architecture: 'ADR-003' });
    expect(evidence.rawOutput.score).toBe(100);
    expect(evidence.rawOutput.reasoning).toContain('mock');
    expect(evidence.ruleOverrides).toEqual([]);
    expect(evidence.createdAt).toBeDefined();
  });
});

describe('GateChainImpl.driftCheck — based_on 漂移检测', () => {
  it('based_on 落后于上游最新版本 → stale=true + staleKeys', async () => {
    const { chain } = makeChain();
    const result = await chain.driftCheck({
      projectId: 'proj-p1',
      stageId: 'test-case',
      basedOn: { requirement: 'requirement@v1', architecture: 'architecture@v2' },
      upstreamLatest: { requirement: 'requirement@v2', architecture: 'architecture@v2' },
    });
    expect(result.stale).toBe(true);
    expect(result.staleKeys).toEqual(['requirement']);
  });

  it('based_on 与上游一致 → 不 stale', async () => {
    const { chain } = makeChain();
    const result = await chain.driftCheck({
      projectId: 'proj-p1',
      stageId: 'test-case',
      basedOn: { requirement: 'requirement' },
      upstreamLatest: { requirement: 'requirement' },
    });
    expect(result.stale).toBe(false);
    expect(result.staleKeys).toEqual([]);
  });
});

describe('GateChainImpl.run — evaluatorRef 按阶段/配置分发 L3', () => {
  it('resolveEvaluator 命中 → 用对应评估器（同一 evaluatorRef 选型生效）', async () => {
    const store = new MemoryArtifactStore();
    const obs = new MemoryObservability();
    const stubA: L3Evaluator = {
      async evaluate(): Promise<L3Evaluation> {
        return { score: 42, risk: 'high', flagged: true, reasoning: 'stub-a', model: 'stub-a', promptVersion: 'pv-a' };
      },
    };
    const registry = evaluatorRegistryFrom(new Map([['rules/l3/a@v1', stubA]]));
    const chain = new GateChainImpl({ artifactStore: store, observability: obs, resolveEvaluator: registry });

    const report = await chain.run(
      makeChainInput({
        stageConfig: makeStageConfig([{ l3: { evaluatorRef: 'rules/l3/a@v1', mode: 'shadow' } }]),
      }),
    );
    expect(report.l3).toEqual({ score: 42, risk: 'high', flagged: true });
    expect(report.decision).toBe('flag'); // shadow：只标记不阻断
    expect(report.decidedBy).toBe('l3');
  });

  it('resolveEvaluator 未命中 → 无兜底，按评估失败只严不松（shadow→flag）', async () => {
    const store = new MemoryArtifactStore();
    const obs = new MemoryObservability();
    const registry = evaluatorRegistryFrom(new Map());
    const chain = new GateChainImpl({ artifactStore: store, observability: obs, resolveEvaluator: registry });

    const report = await chain.run(
      makeChainInput({
        stageConfig: makeStageConfig([{ l3: { evaluatorRef: 'rules/l3/unknown', mode: 'shadow' } }]),
      }),
    );
    // 配了 evaluatorRef 但解析不到 → 不静默回退 Mock，评估失败：flag + 高危标记
    expect(report.l3).toEqual({ score: 0, risk: 'high', flagged: true });
    expect(report.decision).toBe('flag');
    expect(report.decidedBy).toBe('l3');
  });

  it('L3 规则集评估器消费产物内容（artifactContents → 内容面启发式命中）', async () => {
    const store = new MemoryArtifactStore();
    const obs = new MemoryObservability();
    const artifact = makeArtifact(); // based_on 非空，避开 traceability-gap
    await store.put({ ref: artifact, content: '只写了一句没有验收也没有非功能指标的需求' });
    const evaluator = new RuleBasedL3Evaluator(L3_RULES_REQUIREMENT_V1);
    const registry = evaluatorRegistryFrom(new Map([['ruleset/l3-rules@l3-rules-requirement-v1', evaluator]]));
    const chain = new GateChainImpl({ artifactStore: store, observability: obs, resolveEvaluator: registry });

    const report = await chain.run(
      makeChainInput({
        artifacts: [artifact],
        stageConfig: makeStageConfig([
          { l3: { evaluatorRef: 'ruleset/l3-rules@l3-rules-requirement-v1', mode: 'shadow' } },
        ]),
      }),
    );
    // 内容缺 NFR + 缺验收 → 两条 info 命中 → risk medium / flagged true（只标记不阻断）。
    // 注：based_on 非空 + 无 req 上游，traceability-gap/nfr-missing 不触发，故命中只能来自内容面规则。
    expect(report.l3?.flagged).toBe(true);
    expect(report.l3?.risk).toBe('medium');
    expect(report.decision).toBe('flag');
  });
});
