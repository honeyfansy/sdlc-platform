/**
 * @dlc/tool-client — SidecarHttpClient 测试（I3-1：真实边车 HTTP 客户端）。
 *
 * 覆盖（注入 fetchImpl mock，不起真实边车）：
 *  - executeStage 请求体格式（url/method/content-type/body = {context, config}）；
 *  - 响应解析：StageResult 五字段 + 忽略 conversationId（额外字段剥离）；
 *  - health 解析（含 modelTemplate null → undefined 归一，Python DLC_MODEL_TEMPLATE 未设置场景）；
 *  - 错误语义：非 2xx → SidecarHttpError（status + body 摘要）；网络错误原样上抛；
 *    超时（AbortController）上抛 AbortError；2xx 非法响应 → SidecarProtocolError；
 *  - 构造：缺省 baseUrl / env DLC_SIDECAR_BASE / 尾部斜杠归一。
 *
 * 注：assemble({sidecarBaseUrl}) 组合根接线测试留在 @dlc/api（tests/compose.test.ts，
 * 组合根行为属于 api 包）；本包只测客户端自身。makeArtifactRef/sha256 为内联的最小
 * 复刻（原 api tests/helpers.ts 的对应函数），保持本测试自包含、不跨包 import。
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { ArtifactRef, StageConfig, StageContext, StageResult } from '@dlc/contracts';
import {
  SidecarHttpClient,
  SidecarHttpError,
  SidecarProtocolError,
} from '../src/index.js';
import { generateConversationId } from '../src/conversation-id.js';

type MockFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const CTX: StageContext = { projectId: 'p', stageId: 'requirement', stageInputs: [], traceId: 't' };
const CFG: StageConfig = { templateRef: { id: 't', version: 'v1' }, gates: [] };

const OK_RESULT: StageResult = {
  status: 'SUCCESS',
  artifacts: [],
  metrics: { tokens: 10, durationMs: 5, retries: 0 },
};

/** 合法 ArtifactRef（checksum 需满足 artifact-ref schema，否则 L1 校验会拒）。 */
function makeArtifactRef(artifactId = 'req-primary'): ArtifactRef {
  return {
    artifactId,
    type: 'req-doc',
    stage: 'requirement',
    version: 'v1',
    uri: `artifacts/demo-1/requirement/${artifactId}@v1.json`,
    checksum: 'ignored',
    producedBy: 'mock',
    metaHeader: {
      type: 'req-doc',
      stage: 'requirement',
      generated_at: '2026-01-01T00:00:00.000Z',
      contractVersion: '1.0.0',
      based_on: {},
    },
  };
}

/** sha256 hex（确定性，同 seed 同值）。 */
function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/** 构造 json Response（默认 200）。 */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** 捕获最近一次 fetch 调用（url/init）。 */
function lastCall(fetchImpl: ReturnType<typeof vi.fn<MockFetch>>) {
  const [url, init] = fetchImpl.mock.calls.at(-1) ?? [];
  return { url: String(url), init: init ?? {} };
}

describe('SidecarHttpClient.executeStage', () => {
  it('POST {baseUrl}/v1/stages/run，body = {context, config}，headers 含 content-type + X-DLC-Conversation-Id', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () => jsonResponse(OK_RESULT));
    const client = new SidecarHttpClient('http://localhost:8000', { fetchImpl });

    const result = await client.executeStage(CTX, CFG);

    expect(result).toEqual(OK_RESULT);
    const { url, init } = lastCall(fetchImpl);
    expect(url).toBe('http://localhost:8000/v1/stages/run');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      'content-type': 'application/json',
      'X-DLC-Conversation-Id': generateConversationId(CTX.projectId, CTX.stageId, CTX.goalRef),
    });
    expect(JSON.parse(String(init.body))).toEqual({ context: CTX, config: CFG });
  });

  it('解析 StageResult 并忽略响应里额外的 conversationId（返回对象严格五字段）', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () =>
      jsonResponse({ ...OK_RESULT, conversationId: 'uuid-123' }),
    );
    const client = new SidecarHttpClient('http://localhost:8000', { fetchImpl });

    const result = await client.executeStage(CTX, CFG);

    expect(result).toEqual(OK_RESULT);
    expect('conversationId' in result).toBe(false);
    expect(Object.keys(result).sort()).toEqual(['artifacts', 'metrics', 'status']);
  });

  it('保留 gateReport / failure（FAILED 分支），产物数组原样透传', async () => {
    // checksum 需满足 artifact-ref schema（^[a-fA-F0-9]{64}$），否则 L1 校验会拒（契约防线）
    const artifact = { ...makeArtifactRef('req-primary'), checksum: sha256('req-primary') };
    const failed: StageResult = {
      status: 'FAILED',
      artifacts: [artifact],
      gateReport: { decision: 'block', decidedBy: 'l1' },
      failure: { code: 'EXEC_FAILED', reason: '执行异常', retryable: true },
      metrics: { tokens: 1, durationMs: 2, retries: 3 },
    };
    const fetchImpl = vi.fn<MockFetch>(async () => jsonResponse(failed));
    const client = new SidecarHttpClient('http://localhost:8000', { fetchImpl });

    expect(await client.executeStage(CTX, CFG)).toEqual(failed);
  });

  it('可选字段 null 归一：gateReport/failure 为 null 时省略（Python model_dump 可能带 null）', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () =>
      jsonResponse({ ...OK_RESULT, gateReport: null, failure: null }),
    );
    const client = new SidecarHttpClient('http://localhost:8000', { fetchImpl });

    const result = await client.executeStage(CTX, CFG);
    expect(result).toEqual(OK_RESULT);
    expect('gateReport' in result).toBe(false);
    expect('failure' in result).toBe(false);
  });

  it('baseUrl 尾部斜杠归一（不产生双斜杠路径）', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () => jsonResponse(OK_RESULT));
    const client = new SidecarHttpClient('http://localhost:8000///', { fetchImpl });

    await client.executeStage(CTX, CFG);
    expect(lastCall(fetchImpl).url).toBe('http://localhost:8000/v1/stages/run');
  });
});

describe('SidecarHttpClient.health', () => {
  it('GET {baseUrl}/v1/health，解析 {ok, modelTemplate, version}', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () =>
      jsonResponse({ ok: true, modelTemplate: 'gpt-4o', version: '0.2.0' }),
    );
    const client = new SidecarHttpClient('http://localhost:8000', { fetchImpl });

    expect(await client.health()).toEqual({ ok: true, modelTemplate: 'gpt-4o', version: '0.2.0' });
    const { url, init } = lastCall(fetchImpl);
    expect(url).toBe('http://localhost:8000/v1/health');
    expect(init.method).toBe('GET');
  });

  it('modelTemplate/version 为 null 时归一为 undefined（DLC_MODEL_TEMPLATE 未设置场景）', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () => jsonResponse({ ok: true, modelTemplate: null, version: null }));
    const client = new SidecarHttpClient('http://localhost:8000', { fetchImpl });

    expect(await client.health()).toEqual({ ok: true });
  });

  it('ok=false 透传（不替边车裁决健康状态）', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () => jsonResponse({ ok: false, modelTemplate: 'x', version: '1' }));
    const client = new SidecarHttpClient('http://localhost:8000', { fetchImpl });

    expect(await client.health()).toEqual({ ok: false, modelTemplate: 'x', version: '1' });
  });
});

describe('SidecarHttpClient 错误语义', () => {
  it('非 2xx → SidecarHttpError（含 status + body 摘要），不吞', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () => jsonResponse({ detail: 'boom' }, 500));
    const client = new SidecarHttpClient('http://localhost:8000', { fetchImpl });

    const err = await client.executeStage(CTX, CFG).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SidecarHttpError);
    const httpErr = err as SidecarHttpError;
    expect(httpErr.status).toBe(500);
    expect(httpErr.body).toContain('boom');
    expect(httpErr.message).toContain('Sidecar HTTP 500');
  });

  it('非 2xx 空响应体 → SidecarHttpError body 占位 (empty body)', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () => new Response(null, { status: 503 }));
    const client = new SidecarHttpClient('http://localhost:8000', { fetchImpl });

    const err = await client.health().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SidecarHttpError);
    expect((err as SidecarHttpError).status).toBe(503);
    expect((err as SidecarHttpError).body).toBe('(empty body)');
  });

  it('网络错误原样上抛（不被吞）', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () => {
      throw new TypeError('fetch failed');
    });
    const client = new SidecarHttpClient('http://localhost:8000', { fetchImpl });

    const err = await client.executeStage(CTX, CFG).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect((err as Error).message).toBe('fetch failed');
  });

  it('超时（AbortController）→ 上抛 AbortError（timeoutMs 生效）', async () => {
    // mock fetch 挂起，仅在 signal abort 时拒绝 —— 验证 timeoutMs 触发的 abort 被上抛
    const fetchImpl = vi.fn<MockFetch>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        }),
    );
    const client = new SidecarHttpClient('http://localhost:8000', { fetchImpl, timeoutMs: 30 });

    const err = await client.executeStage(CTX, CFG).catch((e: unknown) => e);
    expect(err).toBeDefined();
    expect((err as Error).name).toBe('AbortError');
  });

  it('2xx 但响应体非 JSON → SidecarProtocolError', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () => new Response('not-json', { status: 200 }));
    const client = new SidecarHttpClient('http://localhost:8000', { fetchImpl });

    const err = await client.executeStage(CTX, CFG).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SidecarProtocolError);
  });

  it('2xx 但 status 非法（不在契约枚举）→ SidecarProtocolError（L1 契约防线）', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () => jsonResponse({ ...OK_RESULT, status: 'NOPE' }));
    const client = new SidecarHttpClient('http://localhost:8000', { fetchImpl });

    const err = await client.executeStage(CTX, CFG).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SidecarProtocolError);
  });
});

describe('SidecarHttpClient 构造', () => {
  it('缺省 baseUrl = http://localhost:8000', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () => jsonResponse(OK_RESULT));
    const client = new SidecarHttpClient(undefined, { fetchImpl });

    await client.executeStage(CTX, CFG);
    expect(lastCall(fetchImpl).url).toBe('http://localhost:8000/v1/stages/run');
  });

  it('baseUrl 缺省读 env DLC_SIDECAR_BASE', async () => {
    const prev = process.env.DLC_SIDECAR_BASE;
    process.env.DLC_SIDECAR_BASE = 'http://sidecar-env:9000';
    try {
      const fetchImpl = vi.fn<MockFetch>(async () => jsonResponse(OK_RESULT));
      const client = new SidecarHttpClient(undefined, { fetchImpl });

      await client.executeStage(CTX, CFG);
      expect(lastCall(fetchImpl).url).toBe('http://sidecar-env:9000/v1/stages/run');
    } finally {
      if (prev === undefined) delete process.env.DLC_SIDECAR_BASE;
      else process.env.DLC_SIDECAR_BASE = prev;
    }
  });
});
