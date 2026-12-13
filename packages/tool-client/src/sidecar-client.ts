/**
 * @dlc/tool-client — SidecarHttpClient（M-TOOL-01 真实边车 HTTP 客户端，P6 I3-1）。
 *
 * 职责：编排层调用 Python 边车（packages/sidecar）的 TS 客户端，实现 ToolExecutor 接缝
 * （executeStage / health），替代 MockToolExecutor 作为真实执行体。
 *
 * 下沉来源：本文件自 @dlc/api 下沉到共享包 @dlc/tool-client（api 与 worker 两个组合根共用；
 * worker 的 defaultActivityDeps 已切换到本客户端，见 packages/worker/src/worker.ts）。
 *
 * HTTP 契约（与 packages/sidecar/app/main.py 对齐，只读不改）：
 *   POST /v1/stages/run   请求体 = { context: StageContext, config: StageConfig }；
 *                         响应体 = StageResult 超集（额外 conversationId，本客户端剥离，
 *                         返回对象严格保持 StageResult 契约五字段）。
 *   GET  /v1/health       响应体 = { ok, modelTemplate, version }（modelTemplate 可 null，
 *                         归一化为 undefined，符合 ToolHealth 可选字段）。
 *
 * 错误语义：
 *   - 非 2xx          → 抛 SidecarHttpError（status + body 摘要，不吞）。
 *   - 网络错误/超时   → 原样上抛（fetch 拒绝 / AbortError），调用方自行处理。
 *   - 2xx 但响应体非法（非 JSON / L1 校验不过）→ 抛 SidecarProtocolError（契约对齐防线）。
 *
 * 可测性：fetchImpl 可注入（单测 mock，不起真实边车）；timeoutMs 走 AbortController
 * 超时（默认 600000ms = 10min，可被 env DLC_SIDECAR_TIMEOUT_MS 覆盖；timer unref
 * 不阻塞进程退出）。OpenHands 单阶段 run 通常远超 30s，故默认值取 10min 而非秒级。
 */
import { validateStageResult } from '@dlc/contracts';
import { Agent as UndiciAgent } from 'undici';
import type {
  ArtifactRef,
  Failure,
  GateReport,
  GitRef,
  Metrics,
  StageConfig,
  StageContext,
  StageResult,
} from '@dlc/contracts';
import type { ToolExecutor, ToolHealth } from '@dlc/contracts-internal';
import { generateConversationId } from './conversation-id.js';

/**
 * 长超时 undici dispatcher：AI 单阶段 run 常远超 5 分钟（OpenHands 多轮工具调用），
 * 而 Node 全局 fetch 的 undici headersTimeout/bodyTimeout 默认仅 5 分钟 —— 会在 AI
 * 尚未返回响应头时抛 HeadersTimeoutError。此处把响应头/体超时抬到与 AbortController
 * 同量级（DEFAULT_TIMEOUT_MS），由外层 AbortController 统一兜底。
 */
const LONG_TIMEOUT_DISPATCHER = new UndiciAgent({
  headersTimeout: 2_000_000,
  bodyTimeout: 2_000_000,
});

/** 边车 HTTP 调用失败（非 2xx）：携带 status 与响应体摘要。 */
export class SidecarHttpError extends Error {
  readonly status: number;
  /** 响应体摘要（截断到 BODY_SUMMARY_MAX 字符）。 */
  readonly body: string;

  constructor(status: number, body: string) {
    super(`Sidecar HTTP ${status}: ${body}`);
    this.name = 'SidecarHttpError';
    this.status = status;
    this.body = body;
  }
}

/** 边车 2xx 但响应体非法（非 JSON / L1 契约校验不过）。 */
export class SidecarProtocolError extends Error {
  readonly issues: string[];

  constructor(message: string, issues: string[] = []) {
    super(message);
    this.name = 'SidecarProtocolError';
    this.issues = issues;
  }
}

export interface SidecarClientOptions {
  /** fetch 实现注入（默认 Node 24 全局 fetch；单测 mock 用）。 */
  fetchImpl?: typeof fetch;
  /** 单次请求超时 ms（默认 600000；0/负值 = 立即超时，由调用方自担）。 */
  timeoutMs?: number;
}

const DEFAULT_BASE_URL = 'http://localhost:8000';
/** 单次边车请求超时（约 33min）：真实 agent run（含模型思考）可超 10min，600s 会误杀长任务。 */
const DEFAULT_TIMEOUT_MS = 2_000_000;
const TIMEOUT_ENV = 'DLC_SIDECAR_TIMEOUT_MS';
const BODY_SUMMARY_MAX = 500;
const STAGE_RESULT_STATUSES = ['SUCCESS', 'FAILED', 'GATE_BLOCKED', 'NEEDS_REVIEW'] as const;

/** baseUrl 尾部斜杠归一（'http://h:8000/' → 'http://h:8000'，避免双斜杠路径）。 */
function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

/** 从 env DLC_SIDECAR_TIMEOUT_MS 读超时（ms）；非法/缺省回退 DEFAULT_TIMEOUT_MS。 */
function readTimeoutEnv(): number {
  const raw = process.env[TIMEOUT_ENV];
  if (raw === undefined || raw.trim() === '') return DEFAULT_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TIMEOUT_MS;
  return parsed;
}

/** 非 2xx 时读取响应体摘要（截断；空体给占位说明）。 */
async function readBodySummary(res: Response): Promise<string> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    text = '';
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) return '(empty body)';
  return trimmed.length > BODY_SUMMARY_MAX ? `${trimmed.slice(0, BODY_SUMMARY_MAX)}…` : trimmed;
}

/**
 * 把边车响应 JSON 解析为 StageResult：
 * - 只挑选契约字段（status/artifacts/gitRef/gateReport/failure/metrics），额外字段
 *   （如 conversationId）一律剥离 —— 不破坏 StageResult 契约（schema additionalProperties=false）。
 * - 可选字段（gitRef/gateReport/failure）遇 null/undefined 时省略（Python 侧 model_dump 可能带 null）。
 * - 挑完后做 L1 ajv 校验（@dlc/contracts validateStageResult），不过抛 SidecarProtocolError。
 */
function parseStageResult(data: unknown): StageResult {
  if (typeof data !== 'object' || data === null) {
    throw new SidecarProtocolError('Sidecar 响应体不是 JSON 对象');
  }
  const record = data as Record<string, unknown>;

  const status = record['status'];
  if (
    typeof status !== 'string' ||
    !(STAGE_RESULT_STATUSES as readonly string[]).includes(status)
  ) {
    throw new SidecarProtocolError(
      `Sidecar 响应 status 非法: ${String(status)}（期望 SUCCESS/FAILED/GATE_BLOCKED/NEEDS_REVIEW）`,
    );
  }

  const picked: Record<string, unknown> = {
    status,
    artifacts: record['artifacts'] ?? [],
    metrics: record['metrics'],
  };
  if (record['gitRef'] != null) picked['gitRef'] = record['gitRef'];
  if (record['gateReport'] != null) picked['gateReport'] = record['gateReport'];
  if (record['failure'] != null) picked['failure'] = record['failure'];

  const check = validateStageResult(picked);
  if (!check.valid) {
    const issues = check.issues.map((i) => `${i.instancePath || '/'} ${i.message ?? i.keyword}`.trim());
    throw new SidecarProtocolError(
      `Sidecar 响应不满足 StageResult 契约（L1 校验不过）: ${issues.join('; ') || '未知原因'}`,
      issues,
    );
  }

  return {
    status: status as StageResult['status'],
    artifacts: picked['artifacts'] as ArtifactRef[],
    metrics: picked['metrics'] as Metrics,
    ...(picked['gitRef'] !== undefined ? { gitRef: picked['gitRef'] as GitRef } : {}),
    ...(picked['gateReport'] !== undefined ? { gateReport: picked['gateReport'] as GateReport } : {}),
    ...(picked['failure'] !== undefined ? { failure: picked['failure'] as Failure } : {}),
  };
}

/**
 * 真实边车执行体（M-TOOL-01 接缝实现）。
 *
 * 构造：baseUrl 缺省从 env DLC_SIDECAR_BASE 读，再缺省 http://localhost:8000；
 *       opts.fetchImpl 缺省 Node 全局 fetch；opts.timeoutMs 缺省 600000（可被
 *       env DLC_SIDECAR_TIMEOUT_MS 覆盖，显式 opts.timeoutMs 优先）。
 */
export class SidecarHttpClient implements ToolExecutor {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(baseUrl?: string, opts: SidecarClientOptions = {}) {
    this.baseUrl = normalizeBaseUrl(baseUrl ?? process.env.DLC_SIDECAR_BASE ?? DEFAULT_BASE_URL);
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? readTimeoutEnv();
  }

  /** 执行一个阶段 = 一次边车 Conversation run（POST /v1/stages/run）。 */
  async executeStage(
    ctx: StageContext,
    cfg: StageConfig,
    opts?: { signal?: AbortSignal },
  ): Promise<StageResult> {
    const conversationId = generateConversationId(ctx.projectId, ctx.stageId, ctx.goalRef);
    const { signal, done } = this.withTimeout();
    // ADR-015 P0：外部取消信号（activity 被取消）与内部超时要能同时生效，用组合 signal。
    const combined =
      opts?.signal === undefined
        ? signal
        : (AbortSignal as unknown as { any: (s: AbortSignal[]) => AbortSignal }).any([
            signal,
            opts.signal,
          ]);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/v1/stages/run`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-DLC-Conversation-Id': conversationId,
        },
        body: JSON.stringify({ context: ctx, config: cfg }),
        signal: combined,
        // undici 扩展项：长响应头/体超时（避免 AI 长跑时 HeadersTimeoutError）
        dispatcher: LONG_TIMEOUT_DISPATCHER,
      } as RequestInit & { dispatcher: typeof LONG_TIMEOUT_DISPATCHER });
      if (!res.ok) {
        throw new SidecarHttpError(res.status, await readBodySummary(res));
      }
      let data: unknown;
      try {
        data = await res.json();
      } catch (cause) {
        throw new SidecarProtocolError(
          'Sidecar 2xx 响应体不是合法 JSON',
          [cause instanceof Error ? cause.message : String(cause)],
        );
      }
      return parseStageResult(data);
    } finally {
      done();
    }
  }

  /**
   * ADR-015 P0：让边车停掉该阶段在飞的执行体（旁路止损，best-effort）。
   *
   * 调用时机只有一处：workflow 取消 activity 时，activity 侧发一次（见 worker/activities.ts）。
   * 失败一律吞掉——取消的目的已经达成（阶段落 USER_CANCELED），远端停不下来是二级问题。
   */
  async cancelStage(ctx: StageContext): Promise<void> {
    const conversationId = generateConversationId(ctx.projectId, ctx.stageId, ctx.goalRef);
    const { signal, done } = this.withTimeout();
    try {
      await this.fetchImpl(`${this.baseUrl}/v1/stages/${encodeURIComponent(ctx.stageId)}/cancel`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-DLC-Conversation-Id': conversationId,
        },
        body: JSON.stringify({ conversationId }),
        signal,
      });
    } catch {
      // best-effort：网络/超时/非 2xx 都不抛，不影响取消收口
    } finally {
      done();
    }
  }

  /** 边车健康检查（GET /v1/health，含 modelTemplate 断言 I-22）。 */
  async health(): Promise<ToolHealth> {
    const { signal, done } = this.withTimeout();
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/v1/health`, {
        method: 'GET',
        signal,
        dispatcher: LONG_TIMEOUT_DISPATCHER,
      } as RequestInit & { dispatcher: typeof LONG_TIMEOUT_DISPATCHER });
      if (!res.ok) {
        throw new SidecarHttpError(res.status, await readBodySummary(res));
      }
      const data = (await res.json()) as Partial<ToolHealth> | null;
      return {
        ok: data?.ok === true,
        ...(data?.modelTemplate != null ? { modelTemplate: data.modelTemplate } : {}),
        ...(data?.version != null ? { version: data.version } : {}),
      };
    } finally {
      done();
    }
  }

  /** AbortController 超时：timeoutMs 后 abort；done() 在 finally 清理定时器。 */
  private withTimeout(): { signal: AbortSignal; done: () => void } {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    return { signal: controller.signal, done: () => clearTimeout(timer) };
  }
}
