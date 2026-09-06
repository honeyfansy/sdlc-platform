/**
 * @dlc/knowledge-base — HttpKnowledgeLibrary 测试（注入 fetchImpl mock，不起真实远端）。
 *
 * 覆盖：
 *  - 请求装配：save/get/writeBack/list/submitImport/sampleAudit 的 url/method/body/query；
 *  - 鉴权头：token 存在 → Authorization: Bearer；缺省不带；
 *  - 错误语义：非 2xx → KnowledgeHttpError（statusCode 供上层映射）；2xx 响应体非 JSON /
 *    结构不符返回类型 → KnowledgeProtocolError；
 *  - 构造：baseUrl 尾部斜杠归一。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  HttpKnowledgeLibrary,
  KnowledgeHttpError,
  KnowledgeProtocolError,
  type KnowledgeEntry,
  type KnowledgeImportItem,
  type KnowledgeWriteBack,
} from './index.js';

type MockFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function makeEntry(over: Partial<KnowledgeEntry> = {}): KnowledgeEntry {
  return {
    id: 'kb-1',
    title: '测试知识',
    content: '内容',
    type: 'guideline',
    space: 'flight',
    tags: ['a'],
    sourceRef: 'artifact:doc-1',
    confidence: 0.8,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

function makeImportItem(over: Partial<KnowledgeImportItem> = {}): KnowledgeImportItem {
  return {
    id: 'imp-1',
    title: '待审知识',
    content: '内容',
    space: 'flight',
    source: 'artifact:doc-2',
    confidence: 0.7,
    status: 'pending',
    ...over,
  };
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

describe('HttpKnowledgeLibrary 请求装配', () => {
  it('save：POST /v1/knowledge，body = entry JSON，返回解析的条目', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () => jsonResponse(makeEntry()));
    const lib = new HttpKnowledgeLibrary({ baseUrl: 'http://kb:8080', fetchImpl });

    const saved = await lib.save(makeEntry({ id: 'k1' }));

    expect(saved.title).toBe('测试知识');
    const { url, init } = lastCall(fetchImpl);
    expect(url).toBe('http://kb:8080/v1/knowledge');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ accept: 'application/json', 'content-type': 'application/json' });
    expect(JSON.parse(String(init.body))).toEqual(makeEntry({ id: 'k1' }));
  });

  it('get：GET /v1/knowledge/{id}，无 token 不带 Authorization，条目响应解析、空响应归 undefined', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () => jsonResponse(makeEntry({ id: 'kb-1' })));
    const lib = new HttpKnowledgeLibrary({ baseUrl: 'http://kb:8080/', fetchImpl });

    const found = await lib.get('kb-1');

    expect(found?.id).toBe('kb-1');
    const { url, init } = lastCall(fetchImpl);
    expect(url).toBe('http://kb:8080/v1/knowledge/kb-1'); // baseUrl 尾部斜杠已归一
    expect(init.method).toBe('GET');
    expect(init.headers).toEqual({ accept: 'application/json' });
    expect((init.headers as Record<string, string>)['authorization']).toBeUndefined();

    fetchImpl.mockResolvedValueOnce(jsonResponse(null));
    await expect(lib.get('missing')).resolves.toBeUndefined();
  });

  it('writeBack：POST /v1/knowledge/write-back，body = 写回对象', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () => jsonResponse(makeEntry()));
    const lib = new HttpKnowledgeLibrary({ baseUrl: 'http://kb:8080', fetchImpl });
    const w: KnowledgeWriteBack = {
      action: 'add',
      title: '新知识',
      content: '正文',
      space: 'flight',
      sourceRef: 'artifact:doc-3',
    };

    await lib.writeBack(w);

    const { url, init } = lastCall(fetchImpl);
    expect(url).toBe('http://kb:8080/v1/knowledge/write-back');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual(w);
  });

  it('token 注入 → 每个请求带 Authorization: Bearer <token>', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () => jsonResponse([]));
    const lib = new HttpKnowledgeLibrary({
      baseUrl: 'http://kb:8080',
      token: 'secret-token',
      fetchImpl,
    });

    await lib.list();

    const { init } = lastCall(fetchImpl);
    expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer secret-token');
  });

  it('list：GET /v1/knowledge?space=&type=&limit=&offset=（仅已定义项进 query），响应条目数组', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () => jsonResponse([makeEntry({ id: 'a' }), makeEntry({ id: 'b' })]));
    const lib = new HttpKnowledgeLibrary({ baseUrl: 'http://kb:8080', fetchImpl });

    const rows = await lib.list({ space: 'flight', type: 'guideline', limit: 5, offset: 10 });

    expect(rows).toHaveLength(2);
    const { url } = lastCall(fetchImpl);
    expect(url).toBe('http://kb:8080/v1/knowledge?space=flight&type=guideline&limit=5&offset=10');

    fetchImpl.mockResolvedValueOnce(jsonResponse([makeEntry()]));
    await lib.list({});
    expect(lastCall(fetchImpl).url).toBe('http://kb:8080/v1/knowledge');
  });

  it('count：GET /v1/knowledge/count?space=&type=，响应 number', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () => jsonResponse(3));
    const lib = new HttpKnowledgeLibrary({ baseUrl: 'http://kb:8080', fetchImpl });

    await expect(lib.count({ space: 'flight', type: 'pattern' })).resolves.toBe(3);
    expect(lastCall(fetchImpl).url).toBe('http://kb:8080/v1/knowledge/count?space=flight&type=pattern');
  });

  it('submitImport / approveImport / sampleAudit：路径与 body 约定', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () => jsonResponse(['imp-1']));
    const lib = new HttpKnowledgeLibrary({ baseUrl: 'http://kb:8080', fetchImpl });

    await lib.submitImport([makeImportItem()]);
    let call = lastCall(fetchImpl);
    expect(call.url).toBe('http://kb:8080/v1/knowledge/import');
    expect(JSON.parse(String(call.init.body))).toEqual({ items: [makeImportItem()] });

    fetchImpl.mockResolvedValueOnce(jsonResponse([makeEntry()]));
    await lib.approveImport(['imp-1']);
    call = lastCall(fetchImpl);
    expect(call.url).toBe('http://kb:8080/v1/knowledge/import/approve');
    expect(JSON.parse(String(call.init.body))).toEqual({ ids: ['imp-1'] });

    fetchImpl.mockResolvedValueOnce(jsonResponse([makeImportItem()]));
    await lib.sampleAudit(0.1);
    expect(lastCall(fetchImpl).url).toBe('http://kb:8080/v1/knowledge/import/sample-audit?rate=0.1');

    fetchImpl.mockResolvedValueOnce(jsonResponse([]));
    await lib.sampleAudit();
    expect(lastCall(fetchImpl).url).toBe('http://kb:8080/v1/knowledge/import/sample-audit');
  });

  it('search / searchSemantic：GET 带 q query', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () => jsonResponse([makeEntry()]));
    const lib = new HttpKnowledgeLibrary({ baseUrl: 'http://kb:8080', fetchImpl });

    await lib.search('改签');
    expect(lastCall(fetchImpl).url).toBe('http://kb:8080/v1/knowledge/search?q=%E6%94%B9%E7%AD%BE');

    await lib.searchSemantic('入住');
    expect(lastCall(fetchImpl).url).toBe('http://kb:8080/v1/knowledge/search/semantic?q=%E5%85%A5%E4%BD%8F');
  });
});

describe('HttpKnowledgeLibrary 错误语义', () => {
  it('非 2xx → KnowledgeHttpError（statusCode + 响应体摘要）', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () =>
      new Response('knowledge boom', { status: 500, headers: { 'content-type': 'text/plain' } }),
    );
    const lib = new HttpKnowledgeLibrary({ baseUrl: 'http://kb:8080', fetchImpl });

    const err = await lib.get('kb-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KnowledgeHttpError);
    const httpErr = err as KnowledgeHttpError;
    expect(httpErr.statusCode).toBe(500); // 供上层 httpStatusForError 直接映射
    expect(httpErr.message).toContain('knowledge boom');
  });

  it('2xx 但响应体非 JSON → KnowledgeProtocolError', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () => new Response('<html>gateway</html>', { status: 200 }));
    const lib = new HttpKnowledgeLibrary({ baseUrl: 'http://kb:8080', fetchImpl });

    await expect(lib.get('kb-1')).rejects.toBeInstanceOf(KnowledgeProtocolError);
  });

  it('2xx 但结构不符返回类型 → KnowledgeProtocolError（数组响应当条目 / count 非 number）', async () => {
    const fetchImpl = vi.fn<MockFetch>(async () => jsonResponse([makeEntry()]));
    const lib = new HttpKnowledgeLibrary({ baseUrl: 'http://kb:8080', fetchImpl });

    await expect(lib.get('kb-1')).rejects.toBeInstanceOf(KnowledgeProtocolError);

    fetchImpl.mockResolvedValueOnce(jsonResponse('3'));
    await expect(lib.count({})).rejects.toBeInstanceOf(KnowledgeProtocolError);

    fetchImpl.mockResolvedValueOnce(jsonResponse({ items: [] })); // 若远端用 {items} 包装 → 契约偏差显式暴露
    await expect(lib.list({})).rejects.toBeInstanceOf(KnowledgeProtocolError);
  });
});
