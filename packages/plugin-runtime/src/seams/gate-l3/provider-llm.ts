/**
 * LlmGateL3Evaluator — 门禁 L3 评估器 seam 的真实 LLM Provider。
 *
 * 这是「真实切换」的一刀：把 L3 评估从确定性 MockEvaluator 升级为真实 LLM 评估。
 * 通过 OpenAI 兼容 `/chat/completions` 调 LLM 网关（同源 deploy/.env.example 的
 * `DLC_LLM_*` 约定），把 L3EvaluationInput（阶段、产物、门禁上下文）组织成 prompt，
 * 要求 LLM 返回结构化 JSON（score 0-100 / risk low|medium|high / flagged / reasoning）。
 *
 * 配置全部从 env 读取，绝不写死 secret、绝不落盘：
 *   - DLC_LLM_BASE_URL   —— LLM 网关 base（缺省 http://127.0.0.1:8787/v1，即本机 LiteLLM
 *                           网关；容器内访问宿主可设 http://host.docker.internal:8787/v1）
 *   - DLC_LLM_API_KEY    —— 网关鉴权 token（无缺省值；未配置 → 优雅降级，绝不伪造）
 *   - DLC_LLM_MODEL      —— 模型名（缺省 deepseek-v4-pro#oai，与 deploy/.env.example 一致）
 *
 * 优雅降级（不崩、不 hang）：
 *   - 未配置 api key / base url → evaluate 直接返回确定性保守结果
 *     { score: 0, risk: 'high', flagged: true, reasoning: 'llm not configured — conservative gate' }
 *   - LLM 不可用 / 响应解析失败 → 同样返回保守结果并附原因（保守 = flagged 拦下，不误放行）
 *
 * 作为插件加载（patch 里 `name: '../src/seams/gate-l3/provider-llm.ts'`）：
 * cordis 识别 Service 子类，`super(ctx, 'gateL3')` 在 fiber 激活时注册 `ctx.gateL3`，
 * fiber 卸载时自动撤销 —— 「加载即注册、卸载即撤销」的可逆副作用。
 *
 * 换 Provider = patch 里把 gate-l3-provider 的 name 换成 provider-l3.ts（MockEvaluator，
 * 确定性测试）—— Consumer / Definition / 编排层零改动。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { L3Evaluation, L3EvaluationInput } from '@dlc/orc-gate'
import { GateL3Evaluator } from './definition.js'

/** LLM 网关缺省 base（OpenAI 兼容 /v1；本机 LiteLLM 网关）。 */
const DEFAULT_BASE_URL = 'http://127.0.0.1:8787/v1'
/** 缺省模型（与 deploy/.env.example 的 DLC_LLM_MODEL 一致；pro tool calling 正常）。 */
const DEFAULT_MODEL = 'deepseek-v4-pro#oai'
/** 评估提示词版本（F-406 门禁元指标，防评估器漂移）。 */
const PROMPT_VERSION = 'prompt/l3-gate/llm-v1'
/** 单次 LLM 调用的硬超时（ms）：LLM 不可用也不能 hang。 */
const LLM_TIMEOUT_MS = 30_000
/** 评分上限/下限。 */
const SCORE_MAX = 100
const SCORE_MIN = 0
/** 降级时 model 占位（真实模型未参与评估）。 */
const MODEL_UNAVAILABLE = 'llm-unavailable'

/** OpenAI 兼容 chat completion 响应的最小形状。 */
interface ChatCompletionResponse {
  choices?: Array<{
    message?: { content?: string }
  }>
}

export class LlmGateL3Evaluator extends GateL3Evaluator {
  private readonly baseUrl: string
  private readonly apiKey: string | undefined
  private readonly model: string

  constructor(ctx: Context) {
    super(ctx)
    // env 读取；base/model 有非 secret 的合理缺省，api key 无缺省（缺失即降级）。
    this.baseUrl = trimTrailingSlash(
      process.env.DLC_LLM_BASE_URL ?? process.env.DLC_OPENHANDS_LLM_BASE_URL ?? DEFAULT_BASE_URL,
    )
    this.apiKey = process.env.DLC_LLM_API_KEY
    this.model = process.env.DLC_LLM_MODEL ?? DEFAULT_MODEL
  }

  override providerName(): string {
    return 'llm'
  }

  override async evaluate(input: L3EvaluationInput): Promise<L3Evaluation> {
    // 未配置 LLM（无 api key）：确定性保守结果，不发起网络请求、不 hang。
    if (this.apiKey === undefined || this.apiKey === '') {
      return conservativeEvaluation('llm not configured (DLC_LLM_API_KEY missing) — conservative gate')
    }
    try {
      const content = await this.callChatCompletions(input)
      return this.parseEvaluation(content)
    } catch (error) {
      // LLM 不可用 / 响应非法：优雅降级为保守结果（flagged=true，不误放行），绝不抛给调用方。
      const reason = error instanceof Error ? error.message : String(error)
      return conservativeEvaluation(`llm unavailable (${reason}) — conservative gate`)
    }
  }

  /**
   * 调 OpenAI 兼容 /chat/completions 并返回助手消息 content。
   * 超时 / 非 2xx / 网络错误一律抛错，由 evaluate 降级兜底。
   */
  private async callChatCompletions(input: L3EvaluationInput): Promise<string> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS)
    try {
      const response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: buildPrompt(input) },
          ],
          temperature: 0,
          response_format: { type: 'json_object' },
        }),
        signal: controller.signal,
      })
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 200)
        throw new Error(`HTTP ${response.status} ${response.statusText} ${detail}`.trim())
      }
      const data = (await response.json()) as ChatCompletionResponse
      const content = data.choices?.[0]?.message?.content
      if (typeof content !== 'string' || content.trim() === '') {
        throw new Error('empty assistant content')
      }
      return content
    } finally {
      clearTimeout(timer)
    }
  }

  /** 解析 LLM 返回的 JSON；结构非法或字段越界 → 抛错（由 evaluate 降级兜底）。 */
  private parseEvaluation(content: string): L3Evaluation {
    const parsed = extractJsonObject(content)
    const scoreRaw = parsed.score
    const riskRaw = parsed.risk
    const flaggedRaw = parsed.flagged
    const reasoningRaw = parsed.reasoning

    if (typeof scoreRaw !== 'number' || Number.isNaN(scoreRaw)) {
      throw new Error('invalid score in LLM response')
    }
    if (riskRaw !== 'low' && riskRaw !== 'medium' && riskRaw !== 'high') {
      throw new Error('invalid risk in LLM response')
    }
    if (typeof flaggedRaw !== 'boolean') {
      throw new Error('invalid flagged in LLM response')
    }
    if (typeof reasoningRaw !== 'string' || reasoningRaw.trim() === '') {
      throw new Error('invalid reasoning in LLM response')
    }

    return {
      score: clamp(Math.round(scoreRaw), SCORE_MIN, SCORE_MAX),
      risk: riskRaw,
      flagged: flaggedRaw,
      reasoning: reasoningRaw,
      model: this.model,
      promptVersion: PROMPT_VERSION,
    }
  }
}

/** 系统提示：L3 = LLM 标志层，标记风险但不阻断；只要求 JSON 输出。 */
const SYSTEM_PROMPT = `You are a strict SDLC quality gate assessor (L3 AI gate).
Evaluate the given stage artifacts for traceability, completeness, and risk.
Respond with a single JSON object only (no markdown, no commentary):
{"score": <0-100 integer>, "risk": "low"|"medium"|"high", "flagged": <boolean>, "reasoning": "<concise justification>"}
Rules: score 0-100; risk must be one of low/medium/high; flagged=true when score<60 or a blocking issue is found; reasoning in the same language as the input, at most 3 sentences.`

/** 把 L3EvaluationInput（阶段、产物、门禁上下文）组织成 user prompt。 */
function buildPrompt(input: L3EvaluationInput): string {
  const artifactLines = input.artifacts
    .map(
      (a) =>
        `- artifactId=${a.artifactId} type=${a.type} stage=${a.stage} version=${a.version} checksum=${a.checksum} based_on=${JSON.stringify(a.metaHeader.based_on ?? {})}`,
    )
    .join('\n')
  const stageInputLines = input.stageInputs
    .map((a) => `- ${a.artifactId}@${a.version}`)
    .join('\n')
  return `Evaluate this stage for the L3 gate.
stageId: ${input.stageId}
projectId: ${input.projectId}
traceId: ${input.traceId}
evaluatorRef: ${input.evaluatorRef}
basedOn (upstream input version snapshot): ${JSON.stringify(input.basedOn)}
artifacts produced in this stage:
${artifactLines || '(none)'}
upstream stage inputs:
${stageInputLines || '(none)'}`
}

/** 从 LLM content 里提取 JSON 对象（容忍 ```json 围栏 / 前后杂文）。 */
function extractJsonObject(content: string): Record<string, unknown> {
  const trimmed = content.trim()
  const fenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  try {
    const value: unknown = JSON.parse(fenced)
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>
    }
  } catch {
    // 落在下面用首个 { ... } 截取再试
  }
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start !== -1 && end > start) {
    try {
      const value: unknown = JSON.parse(trimmed.slice(start, end + 1))
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        return value as Record<string, unknown>
      }
    } catch {
      // 继续抛下面的错
    }
  }
  throw new Error('LLM response is not a valid JSON object')
}

/** 保守降级结果：flagged=true 拦下（保守 = 不误放行），带原因说明。 */
function conservativeEvaluation(reason: string): L3Evaluation {
  return {
    score: 0,
    risk: 'high',
    flagged: true,
    reasoning: reason,
    model: MODEL_UNAVAILABLE,
    promptVersion: PROMPT_VERSION,
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '')
}

export default LlmGateL3Evaluator
