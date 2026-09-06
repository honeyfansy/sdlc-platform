/**
 * L3 规则集（v1）单元测试（WBS 7.1：LLM 标志风险，第三层门禁只标记提醒不阻断，由人裁决）：
 * 1. RuleBasedL3Evaluator 命中/不命中规则判定（flagged/risk/score/reasoning）
 * 2. 规则集版本注册/取用（L3RuleRegistry，默认注册表预置 l3-rules-v1）
 * 3. GateChain 注入 l3RuleSet → shadow 模式命中只 flag 不阻断；不注入保持 MockEvaluator 缺省
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_L3_RULE_REGISTRY,
  GateChainImpl,
  L3_RULES_V1,
  L3_RULES_V1_VERSION,
  L3RuleRegistry,
  RuleBasedL3Evaluator,
  createRuleBasedL3Evaluator,
} from '../src/index.js';
import type { L3EvaluationInput, L3RuleSet } from '../src/index.js';
import { MemoryArtifactStore, MemoryObservability, makeArtifact, makeChainInput, makeStageConfig } from './memory.js';

/** 默认干净输入：上游 architecture 已登记、产物 based_on 非空、无密钥形态、metaHeader 一致、无需求输入 → 不应命中任何规则 */
function makeInput(overrides: Partial<L3EvaluationInput> = {}): L3EvaluationInput {
  return {
    evaluatorRef: 'rules/l3/v1',
    artifacts: [makeArtifact()],
    basedOn: { architecture: 'ADR-003' },
    stageInputs: [makeArtifact({ artifactId: 'architecture', type: 'arch-doc', stage: 'architecture' })],
    projectId: 'proj-p1',
    stageId: 'test-case',
    traceId: 'trace-1',
    ...overrides,
  };
}

describe('RuleBasedL3Evaluator — 命中/不命中判定（只标记不阻断）', () => {
  it('干净输入：不命中任何规则 → 不 flag / risk=low / score=100', async () => {
    const evaluator = new RuleBasedL3Evaluator(L3_RULES_V1);
    const r = await evaluator.evaluate(makeInput());
    expect(r.flagged).toBe(false);
    expect(r.risk).toBe('low');
    expect(r.score).toBe(100);
    expect(r.reasoning).toContain('未命中任何规则');
    expect(r.reasoning).toContain('l3-rules-v1');
    expect(r.model).toBe('rule-set/l3-rules@l3-rules-v1');
  });

  it('命中 traceability-gap（warn）→ flag / risk=high / score=40，reasoning 列出命中规则', async () => {
    const evaluator = new RuleBasedL3Evaluator(L3_RULES_V1);
    // 上游 requirement 未登记进 based_on → 可追溯性缺口
    const r = await evaluator.evaluate(
      makeInput({
        stageInputs: [
          makeArtifact({ artifactId: 'architecture', type: 'arch-doc', stage: 'architecture' }),
          makeArtifact({ artifactId: 'requirement', type: 'req-doc', stage: 'requirement' }),
        ],
      }),
    );
    expect(r.flagged).toBe(true);
    expect(r.risk).toBe('high');
    expect(r.score).toBe(40);
    expect(r.reasoning).toContain('traceability-gap');
    expect(r.reasoning).toContain("上游输入 'requirement' 未在 based_on 中登记版本");
  });

  it('命中 hardcoded-secret（warn）→ flag / risk=high，密钥值脱敏不写入 reasoning', async () => {
    const evaluator = new RuleBasedL3Evaluator(L3_RULES_V1);
    const r = await evaluator.evaluate(
      makeInput({ basedOn: { arch: 'ADR-003', token: 'sk-live-abc123' } }),
    );
    expect(r.flagged).toBe(true);
    expect(r.risk).toBe('high');
    expect(r.reasoning).toContain('hardcoded-secret');
    expect(r.reasoning).toContain('已脱敏');
    expect(r.reasoning).not.toContain('sk-live-abc123');
  });

  it('仅命中 nfr-missing（info）→ flag / risk=medium / score=75', async () => {
    const evaluator = new RuleBasedL3Evaluator(L3_RULES_V1);
    const r = await evaluator.evaluate(
      makeInput({
        basedOn: { requirement: 'REQ-001' },
        stageInputs: [makeArtifact({ artifactId: 'requirement', type: 'req-doc', stage: 'requirement' })],
      }),
    );
    expect(r.flagged).toBe(true);
    expect(r.risk).toBe('medium');
    expect(r.score).toBe(75);
    expect(r.reasoning).toContain('nfr-missing');
    expect(r.reasoning).not.toContain('traceability-gap');
  });

  it('仅命中 style-variance（info）→ flag / risk=medium', async () => {
    const evaluator = new RuleBasedL3Evaluator(L3_RULES_V1);
    // 产物字段 stage=dev 与 metaHeader.stage=test-case 不一致 → 风格漂移
    const r = await evaluator.evaluate(makeInput({ artifacts: [makeArtifact({ stage: 'develop' })] }));
    expect(r.flagged).toBe(true);
    expect(r.risk).toBe('medium');
    expect(r.reasoning).toContain('style-variance');
  });

  it('确定性：同一输入两次求值 → 完全相同输出（F-406 防评估器漂移）', async () => {
    const evaluator = new RuleBasedL3Evaluator(L3_RULES_V1);
    const input = makeInput({
      stageInputs: [
        makeArtifact({ artifactId: 'architecture', type: 'arch-doc', stage: 'architecture' }),
        makeArtifact({ artifactId: 'requirement', type: 'req-doc', stage: 'requirement' }),
      ],
    });
    expect(await evaluator.evaluate(input)).toEqual(await evaluator.evaluate(input));
  });

  it('无确定性求值实现的规则：无法验证 → 按该规则 severity 标记（只严不松），提示归 plugin-runtime', async () => {
    const custom: L3RuleSet = {
      id: 'custom',
      version: 'custom-v1',
      rules: [
        {
          id: 'llm-only-judgment',
          description: '需 LLM 语义的规则',
          severity: 'info',
          evaluatorRef: 'rules/l3/llm-only@v1',
        },
      ],
    };
    const evaluator = new RuleBasedL3Evaluator(custom);
    const r = await evaluator.evaluate(makeInput());
    expect(r.flagged).toBe(true);
    expect(r.risk).toBe('medium');
    expect(r.reasoning).toContain('llm-only-judgment');
    expect(r.reasoning).toContain('plugin-runtime');
  });
});

describe('L3RuleRegistry — 规则集版本注册/取用（版本化演进）', () => {
  it('默认注册表预置 l3-rules-v1：4 条规则，severity 全部 info/warn（只标记不阻断）', () => {
    const ruleSet = DEFAULT_L3_RULE_REGISTRY.get(L3_RULES_V1_VERSION);
    expect(ruleSet).toBe(L3_RULES_V1);
    expect(ruleSet?.rules).toHaveLength(4);
    const ids = ruleSet?.rules.map((r) => r.id) ?? [];
    expect(ids).toEqual(expect.arrayContaining(['traceability-gap', 'hardcoded-secret', 'nfr-missing', 'style-variance']));
    for (const rule of ruleSet?.rules ?? []) {
      expect(['info', 'warn']).toContain(rule.severity);
      expect(rule.evaluatorRef).toMatch(/^rules\/l3\//);
    }
  });

  it('get(version)：未注册版本 → undefined', () => {
    expect(DEFAULT_L3_RULE_REGISTRY.get('l3-rules-v99')).toBeUndefined();
  });

  it('register 自定义规则集 → get 取回 / versions 列出；重复版本注册 → 抛错', () => {
    const registry = new L3RuleRegistry();
    const v1: L3RuleSet = { id: 'team-x', version: 'team-x-v1', rules: [] };
    const v2: L3RuleSet = { id: 'team-x', version: 'team-x-v2', rules: [] };
    registry.register(v1);
    registry.register(v2);
    expect(registry.get('team-x-v1')).toBe(v1);
    expect(registry.get('team-x-v2')).toBe(v2);
    expect(registry.versions()).toEqual(['team-x-v1', 'team-x-v2']);
    expect(() => registry.register(v1)).toThrow(/重复注册/);
  });

  it('createRuleBasedL3Evaluator：缺省 l3-rules-v1；未注册版本 → 抛错（防静默降严）', async () => {
    const evaluator = createRuleBasedL3Evaluator();
    expect(await evaluator.evaluate(makeInput())).toMatchObject({ flagged: false, risk: 'low' });
    expect(() => createRuleBasedL3Evaluator('l3-rules-v99')).toThrow(/未注册/);
  });
});

describe('GateChain 注入 l3RuleSet — 接线（LLM 标志门禁：只标记不阻断）', () => {
  it('注入 l3RuleSet + shadow：L3 命中规则 → decision=flag（不阻断）/ decidedBy=l3 / evidenceRef 生成', async () => {
    const store = new MemoryArtifactStore();
    const obs = new MemoryObservability();
    const chain = new GateChainImpl({ artifactStore: store, observability: obs, l3RuleSet: L3_RULES_V1 });
    const input = makeChainInput({
      stageConfig: makeStageConfig([{ l3: { evaluatorRef: 'rules/l3/v1', mode: 'shadow' } }]),
      stageContext: {
        projectId: 'proj-p1',
        stageId: 'test-case',
        stageInputs: [
          makeArtifact({ artifactId: 'requirement', type: 'req-doc', stage: 'requirement' }),
          makeArtifact({ artifactId: 'architecture', type: 'arch-doc', stage: 'architecture' }),
        ],
        traceId: 'trace-1',
      },
      // 产物 only 登记 requirement → architecture 可追溯性缺口（warn 命中）
      artifacts: [makeArtifact({}, { based_on: { requirement: 'REQ-001' } })],
    });

    const report = await chain.run(input);

    expect(report.l1).toBeUndefined(); // 未配 L1 → 不跑 L1
    expect(report.l2?.passed).toBe(true);
    expect(report.l3?.flagged).toBe(true);
    expect(report.l3?.risk).toBe('high');
    expect(report.decision).toBe('flag'); // 只标记不阻断
    expect(report.decidedBy).toBe('l3');
    expect(report.evidenceRef).toMatch(/^evidence\/l3\/test-case\/art-0001\/1\.json$/);
    expect(store.getContent(report.evidenceRef!)).toBeDefined();
  });

  it('不注入 l3Evaluator/l3RuleSet：保持 MockEvaluator 缺省行为（决策/证据不受影响）', async () => {
    const store = new MemoryArtifactStore();
    const obs = new MemoryObservability();
    const chain = new GateChainImpl({ artifactStore: store, observability: obs });
    const input = makeChainInput({
      stageConfig: makeStageConfig([{ l3: { evaluatorRef: 'l3-evaluator/v1', mode: 'shadow' } }]),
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

    expect(report.l3?.flagged).toBe(false);
    expect(report.decision).toBe('pass');
    expect(report.decidedBy).toBe('l3');
    const evidence = JSON.parse(store.getContent(report.evidenceRef!)!);
    expect(evidence.rawOutput.reasoning).toContain('mock');
  });
});
