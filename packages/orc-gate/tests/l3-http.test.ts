/**
 * HttpLlmEvaluator（任务 #5：L3 真实 LLM 评估器）单元测试：
 * - 缺 DLC_LLM_API_KEY → 回退 MockEvaluator（旁路不阻断、不发起网络请求、记日志）
 * - apiKey 就绪 + LLM 网关返回合法 JSON → 解析出 score/risk/flagged/reasoning + model/promptVersion
 * - 调用失败（网络错误 / 非 2xx / 响应非法 / 超时）→ 全部回退 MockEvaluator，绝不抛给调用方
 * - GateChainImpl 注入 HttpLlmEvaluator 集成：真实 LLM 判定进 GateReport + evidence；
 *   缺 token 回退场景下 GateChain 按 Mock 行为判定（旁路不阻断），evidence.model 显示 mock
 */

import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_L3_LLM_BASE_URL,
  DEFAULT_L3_LLM_MODEL,
  HTTP_LLM_PROMPT_VERSION,
  GateChainImpl,
  HttpLlmEvaluator,
  MOCK_MODEL,
  createHttpLlmEvaluator,
  buildHttpLlmPrompt,
} from '../src/index.js';
import type { L3EvaluationInput } from '../src/index.js';
import {
  MemoryArtifactStore,
  MemoryObservability,
  makeArtifact,
  makeChainInput,
  makeStageConfig,
} from './memory.js';

/** 干净 L3 输入（mock 视角 score=100 不 flag：based_on 齐 + 无上游输入未登记） */
function makeInput(overrides: Partial<L3EvaluationInput> = {}): L3EvaluationInput {
  return {
    evaluatorRef: 'http-llm/v1',
    artifacts: [makeArtifact()],
    basedOn: { requirement: 'REQ-001', architecture: 'ADR-003' },
    stageInputs: [],
    projectId: 'proj-p1',
    stageId: 'test-case',
    traceId: 'trace-1',
    ...overrides,
  };
}

/** mock 视角必 flag 的输入（based_on 空 + 上游输入未登记 → score 45 < 60） */
function makeFlaggedInput(): L3EvaluationInput {
  return makeInput({
    artifacts: [makeArtifact({}, { based_on: {} })],
    basedOn: {},
    stageInputs: [
      makeArtifact({ artifactId: 'requirement', type: 'req-doc', stage: 'requirement' }),
      makeArtifact({ artifactId: 'architecture', type: 'arch-doc', stage: 'architecture' }),
    ],
  });
}

const okJson = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** OpenAI 兼容 chat completion 响应封装：LLM 结构化 JSON 在 choices[0].message.content 里 */
const okCompletion = (evaluation: unknown, status = 200): Response =>
  okJson({ choices: [{ message: { content: JSON.stringify(evaluation) } }] }, status);

describe('HttpLlmEvaluator — 缺 token 回退', () => {
  it('无 apiKey（空串）→ 回退 MockEvaluator：不发起网络请求、记日志、不抛错', async () => {
    const fetchImpl = vi.fn(async (): Promise<Response> => {
      throw new Error('fetch 不应被调用');
    }) as unknown as typeof fetch;
    const log = vi.fn();
    const evaluator = new HttpLlmEvaluator({ apiKey: '', fetchImpl, log });

    const r = await evaluator.evaluate(makeInput());

    expect(fetchImpl).not.toHaveBeenCalled(); // 缺 token 绝不发请求
    expect(log).toHaveBeenCalledWith(expect.stringContaining('DLC_LLM_API_KEY missing'));
    // 回退 = MockEvaluator 确定性结果：干净输入 → score 100 / 不 flag
    expect(r.score).toBe(100);
    expect(r.risk).toBe('low');
    expect(r.flagged).toBe(false);
    expect(r.model).toBe(MOCK_MODEL);
    expect(r.reasoning).toContain('fallback to MockEvaluator');
  });

  it('无 apiKey（env DLC_LLM_API_KEY 未设置）→ 同样回退，旁路不阻断', async () => {
    vi.stubEnv('DLC_LLM_API_KEY', '');
    try {
      const fetchImpl = vi.fn(async (): Promise<Response> => {
        throw new Error('fetch 不应被调用');
      }) as unknown as typeof fetch;
      const evaluator = new HttpLlmEvaluator({ fetchImpl });
      const r = await evaluator.evaluate(makeInput());
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(r.model).toBe(MOCK_MODEL);
      expect(r.flagged).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('回退输入若 mock 判定 flag → 原样透出 mock 判定（score 45 / high / flagged），reasoning 前缀注明原因', async () => {
    const evaluator = new HttpLlmEvaluator({ apiKey: '' });
    const r = await evaluator.evaluate(makeFlaggedInput());
    expect(r.flagged).toBe(true);
    expect(r.score).toBe(45);
    expect(r.risk).toBe('high');
    expect(r.model).toBe(MOCK_MODEL);
    expect(r.reasoning).toContain('fallback to MockEvaluator');
  });
});

describe('HttpLlmEvaluator — 真实 LLM 调用与解析', () => {
  it('网关返回合法 JSON → 解析出 score/risk/flagged/reasoning + model/promptVersion', async () => {
    const fetchImpl = vi.fn(async () =>
      okCompletion({ score: 88, risk: 'low', flagged: false, reasoning: '干净产物，可追溯性完整' }),
    ) as unknown as typeof fetch;
    const evaluator = new HttpLlmEvaluator({ apiKey: 'test-key', fetchImpl });

    const r = await evaluator.evaluate(makeInput());

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      `${DEFAULT_L3_LLM_BASE_URL}/chat/completions`,
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer test-key' }),
        body: expect.stringContaining(`"model":"${DEFAULT_L3_LLM_MODEL}"`),
      }),
    );
    expect(r.score).toBe(88);
    expect(r.risk).toBe('low');
    expect(r.flagged).toBe(false);
    expect(r.reasoning).toBe('干净产物，可追溯性完整');
    expect(r.model).toBe(DEFAULT_L3_LLM_MODEL); // F-406：实际模型写入评估结果
    expect(r.promptVersion).toBe(HTTP_LLM_PROMPT_VERSION);
  });

  it('容忍 ```json 围栏包裹的响应 → 解析成功', async () => {
    const content = '```json\n{"score": 30, "risk": "high", "flagged": true, "reasoning": "可追溯性缺口"}\n```';
    const fetchImpl = vi.fn(async () => okJson({ choices: [{ message: { content } }] })) as unknown as typeof fetch;
    const evaluator = new HttpLlmEvaluator({ apiKey: 'k', fetchImpl });
    const r = await evaluator.evaluate(makeInput());
    expect(r.score).toBe(30);
    expect(r.flagged).toBe(true);
  });

  it('score 越界 → clamp 到 0-100', async () => {
    const fetchImpl = vi.fn(async () =>
      okCompletion({ score: 250, risk: 'medium', flagged: true, reasoning: 'clamp' }),
    ) as unknown as typeof fetch;
    const r = await new HttpLlmEvaluator({ apiKey: 'k', fetchImpl }).evaluate(makeInput());
    expect(r.score).toBe(100);
  });

  it('工厂 createHttpLlmEvaluator 返回 HttpLlmEvaluator 实例', () => {
    expect(createHttpLlmEvaluator()).toBeInstanceOf(HttpLlmEvaluator);
  });

  it('buildHttpLlmPrompt 包含阶段与产物可见面', () => {
    const prompt = buildHttpLlmPrompt(makeInput());
    expect(prompt).toContain('stageId: test-case');
    expect(prompt).toContain('art-0001');
    expect(prompt).toContain('basedOn');
  });
});

describe('HttpLlmEvaluator — 调用失败全部回退（旁路不阻断，记日志）', () => {
  const fallbackInput = makeFlaggedInput(); // mock 判定 flag，便于断言回退结果

  async function expectFallback(fetchImpl: typeof fetch, evaluatorOpts: Parameters<typeof HttpLlmEvaluator>[0] = {}) {
    const log = vi.fn();
    const evaluator = new HttpLlmEvaluator({ apiKey: 'k', fetchImpl, log, ...evaluatorOpts });
    const r = await evaluator.evaluate(fallbackInput);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('llm unavailable'));
    expect(r.flagged).toBe(true); // mock 判定透出（45/high）
    expect(r.model).toBe(MOCK_MODEL);
    expect(r.reasoning).toContain('fallback to MockEvaluator');
    return r;
  }

  it('网络错误（fetch reject）→ 回退', async () => {
    const fetchImpl = vi.fn(async (): Promise<Response> => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    await expectFallback(fetchImpl);
  });

  it('HTTP 非 2xx（500）→ 回退', async () => {
    const fetchImpl = vi.fn(async () => new Response('gateway boom', { status: 500 })) as unknown as typeof fetch;
    await expectFallback(fetchImpl);
  });

  it('响应非 JSON → 回退', async () => {
    const fetchImpl = vi.fn(async () => new Response('not json at all', { status: 200 })) as unknown as typeof fetch;
    await expectFallback(fetchImpl);
  });

  it('JSON 字段非法（score 为字符串）→ 回退', async () => {
    const fetchImpl = vi.fn(async () =>
      okJson({ score: '88', risk: 'low', flagged: false, reasoning: 'x' }),
    ) as unknown as typeof fetch;
    await expectFallback(fetchImpl);
  });

  it('JSON 缺 reasoning → 回退', async () => {
    const fetchImpl = vi.fn(async () => okJson({ score: 50, risk: 'medium', flagged: true })) as unknown as typeof fetch;
    await expectFallback(fetchImpl);
  });

  it('超时（abort）→ 回退，不 hang', async () => {
    const fetchImpl = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
    ) as unknown as typeof fetch;
    await expectFallback(fetchImpl, { timeoutMs: 30 });
  });
});

describe('GateChainImpl × HttpLlmEvaluator 集成（任务 #5：真实 LLM 接入运行时）', () => {
  it('注入真实 LLM 评估器（shadow 模式 flagged）→ decision=flag（不阻断），evidence 记录真实模型', async () => {
    const store = new MemoryArtifactStore();
    const fetchImpl = vi.fn(async () =>
      okCompletion({ score: 40, risk: 'high', flagged: true, reasoning: '可追溯性缺口（LLM）' }),
    ) as unknown as typeof fetch;
    const chain = new GateChainImpl({
      artifactStore: store,
      observability: new MemoryObservability(),
      l3Evaluator: new HttpLlmEvaluator({ apiKey: 'test-key', fetchImpl }),
    });

    const report = await chain.run(
      makeChainInput({
        stageConfig: makeStageConfig([{ l3: { evaluatorRef: 'http-llm/v1', mode: 'shadow' } }]),
      }),
    );

    expect(fetchImpl).toHaveBeenCalledTimes(1); // 真实 LLM 被调用
    expect(report.decision).toBe('flag'); // shadow：LLM flagged → flag，不阻断
    expect(report.decidedBy).toBe('l3');
    expect(report.l3?.score).toBe(40);
    expect(report.l3?.risk).toBe('high');
    expect(report.l3?.flagged).toBe(true);
    // F-405 证据链：evidence 记录真实模型（F-406 防评估器漂移）——
    // GateReport.l3 只含 score/risk/flagged（冻结契约），model 存 evidence
    const evidence = JSON.parse(store.getContent(report.evidenceRef!)!);
    expect(evidence.model).toBe(DEFAULT_L3_LLM_MODEL);
    expect(evidence.rawOutput.reasoning).toContain('可追溯性缺口');
  });

  it('注入真实 LLM 评估器（block 模式 flagged）→ decision=block', async () => {
    const fetchImpl = vi.fn(async () =>
      okCompletion({ score: 20, risk: 'high', flagged: true, reasoning: '阻断级风险' }),
    ) as unknown as typeof fetch;
    const chain = new GateChainImpl({
      artifactStore: new MemoryArtifactStore(),
      observability: new MemoryObservability(),
      l3Evaluator: new HttpLlmEvaluator({ apiKey: 'test-key', fetchImpl }),
    });

    const report = await chain.run(
      makeChainInput({
        stageConfig: makeStageConfig([{ l3: { evaluatorRef: 'http-llm/v1', mode: 'block' } }]),
      }),
    );
    expect(report.decision).toBe('block');
    expect(report.decidedBy).toBe('l3');
    expect(report.l3?.flagged).toBe(true);
  });

  it('缺 token 回退场景 → GateChain 按 Mock 行为判定（旁路不阻断），evidence.model 显示 mock', async () => {
    const store = new MemoryArtifactStore();
    const chain = new GateChainImpl({
      artifactStore: store,
      observability: new MemoryObservability(),
      l3Evaluator: new HttpLlmEvaluator({ apiKey: '' }), // 缺 token → 内部回退 Mock
    });

    const report = await chain.run(
      makeChainInput({
        stageConfig: makeStageConfig([{ l3: { evaluatorRef: 'http-llm/v1', mode: 'shadow' } }]),
        // mock 判定必 flag 的输入（based_on 空 + 两个上游输入未登记 → score 45 < 60）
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
      }),
    );

    expect(report.decision).toBe('flag'); // 旁路不阻断：mock flagged → shadow flag（非 block）
    expect(report.decidedBy).toBe('l3');
    const evidence = JSON.parse(store.getContent(report.evidenceRef!)!);
    expect(evidence.model).toBe(MOCK_MODEL); // F-406：真实模型未参与，evidence 可追溯
    expect(evidence.rawOutput.reasoning).toContain('fallback to MockEvaluator');
  });
});
