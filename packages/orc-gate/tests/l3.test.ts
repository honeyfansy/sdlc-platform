/**
 * L3 单元测试：MockEvaluator 确定性 + 证据链写入（F-405）。
 */

import { describe, expect, it } from 'vitest';
import { MockEvaluator, writeL3Evidence } from '../src/index.js';
import type { L3EvaluationInput } from '../src/index.js';
import { MemoryArtifactStore, makeArtifact } from './memory.js';

function makeInput(overrides: Partial<L3EvaluationInput> = {}): L3EvaluationInput {
  return {
    evaluatorRef: 'l3-evaluator/v1',
    artifacts: [makeArtifact()],
    basedOn: { requirement: 'REQ-001', architecture: 'ADR-003' },
    stageInputs: [
      makeArtifact({ artifactId: 'requirement', type: 'req-doc', stage: 'requirement' }),
      makeArtifact({ artifactId: 'architecture', type: 'arch-doc', stage: 'architecture' }),
    ],
    projectId: 'proj-p1',
    stageId: 'test-case',
    traceId: 'trace-1',
    ...overrides,
  };
}

describe('MockEvaluator — 确定性（同一输入 → 同一输出）', () => {
  it('两次相同输入 → 完全相同输出', async () => {
    const evaluator = new MockEvaluator();
    const input = makeInput();
    const a = await evaluator.evaluate(input);
    const b = await evaluator.evaluate(input);
    expect(a).toEqual(b);
  });

  it('based_on 覆盖全部上游输入 → score 100 / low / 不 flag', async () => {
    const evaluator = new MockEvaluator();
    const r = await evaluator.evaluate(makeInput());
    expect(r.score).toBe(100);
    expect(r.risk).toBe('low');
    expect(r.flagged).toBe(false);
    expect(r.reasoning).toContain('mock');
  });

  it('based_on 空 + 上游两输入未登记 → flag（score < 60）', async () => {
    const evaluator = new MockEvaluator();
    const r = await evaluator.evaluate(
      makeInput({
        artifacts: [makeArtifact({}, { based_on: {} })],
        basedOn: {},
      }),
    );
    expect(r.flagged).toBe(true);
    expect(r.score).toBeLessThan(60);
  });

  it('无产物 → score 0 / high / flag', async () => {
    const evaluator = new MockEvaluator();
    const r = await evaluator.evaluate(makeInput({ artifacts: [], basedOn: {} }));
    expect(r.score).toBe(0);
    expect(r.risk).toBe('high');
    expect(r.flagged).toBe(true);
  });
});

describe('writeL3Evidence — F-405 证据链', () => {
  it('写入 ArtifactStore 并返回 evidence/l3/{stageId}/{artifactId}/{attempt}.json', async () => {
    const store = new MemoryArtifactStore();
    const evaluation = {
      score: 45,
      risk: 'high' as const,
      flagged: true,
      reasoning: 'mock: 输入 requirement 未在 based_on 中登记',
      model: 'mock-llm/deterministic-v1',
      promptVersion: 'prompt/l3-gate/mock-v1',
    };
    const result = await writeL3Evidence(store, {
      stageId: 'test-case',
      artifacts: [makeArtifact()],
      evaluatorRef: 'l3-evaluator/v1',
      evaluation,
      basedOn: { requirement: 'REQ-001' },
    });

    expect(result.ref).toBe('evidence/l3/test-case/art-0001/1.json');

    const content = store.getContent(result.ref);
    expect(content).toBeDefined();
    const record = JSON.parse(content!);
    expect(record.evaluatorRef).toBe('l3-evaluator/v1');
    expect(record.model).toBe('mock-llm/deterministic-v1');
    expect(record.promptVersion).toBe('prompt/l3-gate/mock-v1');
    expect(record.inputs).toEqual({ requirement: 'REQ-001' });
    expect(record.rawOutput).toEqual({
      score: 45,
      risk: 'high',
      flagged: true,
      reasoning: 'mock: 输入 requirement 未在 based_on 中登记',
    });
    expect(record.ruleOverrides).toEqual([]);
    expect(record.createdAt).toBeDefined();
  });

  it('无产物时 evidenceRef 用 all 作 artifactId 占位', async () => {
    const store = new MemoryArtifactStore();
    const result = await writeL3Evidence(store, {
      stageId: 'develop',
      artifacts: [],
      evaluatorRef: 'l3-evaluator/v1',
      evaluation: { score: 0, risk: 'high', flagged: true, reasoning: 'mock: 无产物可评估' },
      basedOn: {},
    });
    expect(result.ref).toBe('evidence/l3/develop/all/1.json');
  });
});
