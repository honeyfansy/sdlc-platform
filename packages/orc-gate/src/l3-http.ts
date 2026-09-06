/**
 * @dlc/orc-gate — M-ORC-02 门禁编排：L3 真实 LLM 评估器（HttpLlmEvaluator，任务 #5）。
 *
 * 把 L3 评估从确定性 MockEvaluator 升级为真实 LLM 评估：通过 OpenAI 兼容
 * `/chat/completions` 调 LLM 网关（缺省 http://127.0.0.1:8787/v1，与 deploy/.env.example
 * 的 `DLC_LLM_*` 约定同源），把 L3EvaluationInput（阶段/产物/门禁上下文）组织成 prompt，
 * 要求 LLM 返回结构化 JSON（score 0-100 / risk low|medium|high / flagged / reasoning）。
 *
 * 配置（全部可注入/读 env，绝不写死 secret、绝不落盘）：
 *   - baseUrl —— LLM 网关 base（缺省 http://127.0.0.1:8787/v1；env DLC_LLM_BASE_URL 可覆盖）
 *   - model   —— 模型名（缺省 deepseek-v4-pro#oai；env DLC_LLM_MODEL 可覆盖）
 *   - apiKey  —— 网关鉴权 token（缺省读 env DLC_LLM_API_KEY，无缺省值）
 *
 * 优雅降级（旁路不阻断，记日志）：缺 token 或调用失败（网络错误 / 非 2xx / 响应解析失败 /
 * 超时）→ 回退注入的 fallback 评估器（缺省 MockEvaluator，确定性），绝不抛给调用方 ——
 * 真实 LLM 不可用时门禁行为与「未接入 LLM」完全一致，不因 LLM 故障误阻断。
 * 回退评估的 reasoning 前缀注明 llm-unavailable 原因，evidence 中 model 显示 mock 模型 ——
 * F-406 防评估器漂移：真实模型未参与评估时可追溯。
 *
 * 接入方式：GateChainImpl 构造参数 `l3Evaluator` 注入本评估器实例即接入真实 LLM
 * （GateChainImpl 缺省仍 MockEvaluator，零契约变更）；hook 化场景经
 * createGateHooks({ l3: { evaluator: new HttpLlmEvaluator() } }) 注入 gate:l3。
 *
 * 依赖边界（AT-1）：只 import @dlc/contracts / @dlc/contracts-internal + node 内建；
 * fetch 为 Node ≥24 全局（本包不引入 DOM / 不 import plugin-runtime）。
 */

import type { L3Evaluation, L3EvaluationInput, L3Evaluator } from './types.js';
import { MockEvaluator, MOCK_MODEL } from './l3.js';

/** LLM 网关缺省 base（OpenAI 兼容 /v1；本机 LiteLLM 网关，与 plugin-runtime gate-l3 provider-llm 同源）。 */
export const DEFAULT_L3_LLM_BASE_URL = 'http://127.0.0.1:8787/v1';
/** 缺省模型（与 deploy/.env.example 的 DLC_LLM_MODEL 一致）。 */
export const DEFAULT_L3_LLM_MODEL = 'deepseek-v4-pro#oai';
/** 评估提示词版本（F-406 门禁元指标，防评估器漂移）。 */
export const HTTP_LLM_PROMPT_VERSION = 'prompt/l3-gate/http-llm-v1';
/** 单次 LLM 调用的硬超时（ms）：LLM 不可用也不能 hang。 */
const LLM_TIMEOUT_MS = 30_000;
/** 评分上下限。 */
const SCORE_MAX = 100;
const SCORE_MIN = 0;

/** HttpLlmEvaluator 构造选项（全部可选，缺省读 env / 用常量缺省）。 */
export interface HttpLlmEvaluatorOptions {
  /** LLM 网关 base（缺省 http://127.0.0.1:8787/v1；env DLC_LLM_BASE_URL 可覆盖） */
  baseUrl?: string;
  /** 模型名（缺省 deepseek-v4-pro#oai；env DLC_LLM_MODEL 可覆盖） */
  model?: string;
  /** 网关鉴权 token（缺省读 env DLC_LLM_API_KEY；无缺省值，缺失 → 回退） */
  apiKey?: string;
  /** 单次调用硬超时 ms（缺省 30_000） */
  timeoutMs?: number;
  /** fetch 实现注入（测试替身；缺省 globalThis.fetch） */
  fetchImpl?: typeof fetch;
  /** 日志回调（缺省 console.warn；回退时记录 llm-unavailable 原因） */
  log?: (message: string) => void;
  /** 回退评估器（缺省 MockEvaluator，确定性；缺 token/调用失败时旁路不阻断） */
  fallback?: L3Evaluator;
}

/** OpenAI 兼容 chat completion 响应的最小形状。 */
interface ChatCompletionResponse {
  choices?: Array<{
    message?: { content?: string };
  }>;
}

/**
 * 真实 LLM 的 L3 评估器：调 LLM 网关 /chat/completions 求 score/risk/flagged。
 * 缺 token 或调用失败 → 回退 fallback（缺省 MockEvaluator）：旁路不阻断、记日志、不抛错。
 */
export class HttpLlmEvaluator implements L3Evaluator {
  readonly #baseUrl: string;
  readonly #model: string;
  readonly #apiKey: string | undefined;
  readonly #timeoutMs: number;
  readonly #fetchImpl: typeof fetch;
  readonly #log: (message: string) => void;
  readonly #fallback: L3Evaluator;

  constructor(options: HttpLlmEvaluatorOptions = {}) {
    this.#baseUrl = trimTrailingSlash(
      options.baseUrl ?? process.env.DLC_LLM_BASE_URL ?? DEFAULT_L3_LLM_BASE_URL,
    );
    this.#model = options.model ?? process.env.DLC_LLM_MODEL ?? DEFAULT_L3_LLM_MODEL;
    this.#apiKey = options.apiKey ?? process.env.DLC_LLM_API_KEY;
    this.#timeoutMs = options.timeoutMs ?? LLM_TIMEOUT_MS;
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.#log = options.log ?? ((message) => console.warn(message));
    this.#fallback = options.fallback ?? new MockEvaluator();
  }

  async evaluate(input: L3EvaluationInput): Promise<L3Evaluation> {
    // 未配置 LLM（无 api key）：旁路不阻断，回退 fallback（缺省 MockEvaluator），
    // 不发起网络请求、不 hang、不抛错（缺 token 本身不是门禁判定依据）。
    if (this.#apiKey === undefined || this.#apiKey === '') {
      return this.#fallbackWith('llm not configured (DLC_LLM_API_KEY missing)', input);
    }
    try {
      const content = await this.#callChatCompletions(input);
      return this.#parseEvaluation(content);
    } catch (error) {
      // LLM 不可用 / 响应非法：旁路不阻断，回退 fallback（缺省 MockEvaluator），绝不抛给调用方。
      const reason = error instanceof Error ? error.message : String(error);
      return this.#fallbackWith(`llm unavailable (${reason})`, input);
    }
  }

  /** 调 OpenAI 兼容 /chat/completions 并返回助手消息 content；超时/非 2xx/网络错误一律抛错（evaluate 兜底）。 */
  async #callChatCompletions(input: L3EvaluationInput): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const response = await this.#fetchImpl(`${this.#baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.#apiKey}`,
        },
        body: JSON.stringify({
          model: this.#model,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: buildHttpLlmPrompt(input) },
          ],
          temperature: 0,
          response_format: { type: 'json_object' },
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 200);
        throw new Error(`HTTP ${response.status} ${response.statusText} ${detail}`.trim());
      }
      const data = (await response.json()) as ChatCompletionResponse;
      const content = data.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || content.trim() === '') {
        throw new Error('empty assistant content');
      }
      return content;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 解析 LLM 返回的 JSON；结构非法或字段越界 → 抛错（evaluate 回退兜底）。 */
  #parseEvaluation(content: string): L3Evaluation {
    const parsed = extractJsonObject(content);
    const { score, risk, flagged, reasoning } = parsed;

    if (typeof score !== 'number' || Number.isNaN(score)) {
      throw new Error('invalid score in LLM response');
    }
    if (risk !== 'low' && risk !== 'medium' && risk !== 'high') {
      throw new Error('invalid risk in LLM response');
    }
    if (typeof flagged !== 'boolean') {
      throw new Error('invalid flagged in LLM response');
    }
    if (typeof reasoning !== 'string' || reasoning.trim() === '') {
      throw new Error('invalid reasoning in LLM response');
    }

    return {
      score: clamp(Math.round(score), SCORE_MIN, SCORE_MAX),
      risk,
      flagged,
      reasoning,
      model: this.#model,
      promptVersion: HTTP_LLM_PROMPT_VERSION,
    };
  }

  /** 回退：记日志 + 委托 fallback（缺省 MockEvaluator，确定性）；reasoning 前缀注明原因（F-406 可追溯）。 */
  async #fallbackWith(reason: string, input: L3EvaluationInput): Promise<L3Evaluation> {
    this.#log(`[gate:l3 http-llm] ${reason} — fallback to MockEvaluator (bypass, no block)`);
    const fallback = await this.#fallback.evaluate(input);
    return {
      ...fallback,
      // 前缀注明真实 LLM 未参与评估（旁路不阻断）；model 仍为 fallback 的模型（mock-llm/...），
      // evidence 可追溯：本轮 L3 未用真实模型。
      reasoning: `[${reason} — fallback to MockEvaluator] ${fallback.reasoning ?? ''}`,
      model: fallback.model ?? MOCK_MODEL,
    };
  }
}

/** 系统提示：L3 = LLM 标志层，标记风险但不阻断；只要求 JSON 输出。 */
const SYSTEM_PROMPT = `You are a strict SDLC quality gate assessor (L3 AI gate).
Evaluate the given stage artifacts for traceability, completeness, and risk.
Respond with a single JSON object only (no markdown, no commentary):
{"score": <0-100 integer>, "risk": "low"|"medium"|"high", "flagged": <boolean>, "reasoning": "<concise justification>"}
Rules: score 0-100; risk must be one of low/medium/high; flagged=true when score<60 or a blocking issue is found; reasoning in the same language as the input, at most 3 sentences.`;

/** 把 L3EvaluationInput（阶段、产物、门禁上下文）组织成 user prompt（与 plugin-runtime gate-l3 provider-llm 同口径）。 */
export function buildHttpLlmPrompt(input: L3EvaluationInput): string {
  const artifactLines = input.artifacts
    .map(
      (a) =>
        `- artifactId=${a.artifactId} type=${a.type} stage=${a.stage} version=${a.version} checksum=${a.checksum} based_on=${JSON.stringify(a.metaHeader.based_on ?? {})}`,
    )
    .join('\n');
  const stageInputLines = input.stageInputs.map((a) => `- ${a.artifactId}@${a.version}`).join('\n');
  const contentLines = Object.entries(input.artifactContents ?? {})
    .map(([artifactId, content]) => `--- content of ${artifactId} ---\n${content}`)
    .join('\n');
  return `Evaluate this stage for the L3 gate.
stageId: ${input.stageId}
projectId: ${input.projectId}
traceId: ${input.traceId}
evaluatorRef: ${input.evaluatorRef}
basedOn (upstream input version snapshot): ${JSON.stringify(input.basedOn)}
artifacts produced in this stage:
${artifactLines || '(none)'}
upstream stage inputs:
${stageInputLines || '(none)'}
artifact contents:
${contentLines || '(none)'}`;
}

/** 从 LLM content 里提取 JSON 对象（容忍 ```json 围栏 / 前后杂文）。 */
export function extractJsonObject(content: string): Record<string, unknown> {
  const trimmed = content.trim();
  const fenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const value: unknown = JSON.parse(fenced);
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // 落在下面用首个 { ... } 截取再试
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      const value: unknown = JSON.parse(trimmed.slice(start, end + 1));
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        return value as Record<string, unknown>;
      }
    } catch {
      // 继续抛下面的错
    }
  }
  throw new Error('LLM response is not a valid JSON object');
}

/** 工厂：读 env / 常量缺省构造 HttpLlmEvaluator（缺 token 或调用失败自动回退 MockEvaluator）。 */
export function createHttpLlmEvaluator(options: HttpLlmEvaluatorOptions = {}): HttpLlmEvaluator {
  return new HttpLlmEvaluator(options);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}
