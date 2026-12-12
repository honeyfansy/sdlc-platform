/**
 * ADR-013 读写分面 / 能力协商 / 命名空间映射 / 阶段检索策略
 */
import { describe, expect, it } from 'vitest';
import type { KnowledgeCapabilities, KnowledgeChunk } from '@dlc/contracts';
import {
  CapabilityAwareRouter,
  InMemoryKnowledgeLibrary,
  KEYWORD_ONLY_CAPABILITIES,
  LOCAL_CAPABILITIES,
  NamespaceMap,
  type KnowledgeEntry,
  type RetrievalProvider,
  createLibraryRetrievalProvider,
  isRetrievalAllowed,
  retrievalModeOf,
  satisfies,
  toChunk,
} from './index.js';

function entry(over: Partial<KnowledgeEntry> & { id: string }): KnowledgeEntry {
  return {
    title: `标题-${over.id}`,
    content: `内容-${over.id}：退改签规则说明`,
    type: 'guideline',
    space: 'flight',
    tags: ['refund'],
    sourceRef: `artifact://${over.id}`,
    confidence: 0.9,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
    ...over,
  };
}

async function seededLibrary(): Promise<InMemoryKnowledgeLibrary> {
  const lib = new InMemoryKnowledgeLibrary();
  for (const id of ['a', 'b', 'c']) await lib.save(entry({ id }));
  return lib;
}

describe('createLibraryRetrievalProvider（读平面适配）', () => {
  it('条目映射为 chunk，embeddingModel + dim 必填且来自能力声明', async () => {
    const provider = createLibraryRetrievalProvider(await seededLibrary());
    const chunks = await provider.search({ query: '退改签', topK: 2 });
    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.embeddingModel).toBe('local-tfidf');
    expect(chunks[0]!.dim).toBe(1);
    expect(chunks[0]!.docVersion).toBe('2026-12-02T00:00:00.000Z');
    expect(chunks[0]!.score).toBe(1); // 同源内名次衰减，只保证单调
    expect(chunks[1]!.score).toBeLessThan(chunks[0]!.score);
  });

  it('capabilities.semantic=false 时自动降级关键词检索（D3）', async () => {
    let semanticCalls = 0;
    let keywordCalls = 0;
    const lib = await seededLibrary();
    const origSearch = lib.search.bind(lib);
    const origSemantic = lib.searchSemantic.bind(lib);
    lib.search = async (q: string) => (keywordCalls++, origSearch(q));
    lib.searchSemantic = async (q: string) => (semanticCalls++, origSemantic(q));
    const spy = lib;

    const semanticProvider = createLibraryRetrievalProvider(spy, { capabilities: LOCAL_CAPABILITIES });
    await semanticProvider.search({ query: '退改签' });
    expect(semanticCalls).toBe(1);

    const keywordProvider = createLibraryRetrievalProvider(spy, {
      capabilities: KEYWORD_ONLY_CAPABILITIES,
    });
    await keywordProvider.search({ query: '退改签' });
    expect(keywordCalls).toBe(1);
    expect(semanticCalls).toBe(1); // 未再走语义
  });

  it('mode=keyword 显式强制关键词（即使 provider 有语义能力）', async () => {
    const lib = await seededLibrary();
    let semanticCalls = 0;
    const origSemantic = lib.searchSemantic.bind(lib);
    lib.searchSemantic = async (q: string) => (semanticCalls++, origSemantic(q));
    await createLibraryRetrievalProvider(lib).search({ query: '退改签', mode: 'keyword' });
    expect(semanticCalls).toBe(0);
  });

  it('超长正文按 maxChunkChars 截断', async () => {
    const chunk = toChunk(entry({ id: 'long', content: '退改签'.repeat(100) }), 0, LOCAL_CAPABILITIES, 100);
    expect(chunk.text).toHaveLength(100);
  });
});

describe('NamespaceMap（D5 显式映射，不在代码里拼路径）', () => {
  it('已映射返回 namespace，未映射抛错', () => {
    const map = new NamespaceMap({ flight: 'kb-prod-flight', hotel: 'kb-prod-hotel' });
    expect(map.resolve('flight')).toBe('kb-prod-flight');
    expect(map.resolve(' hotel ')).toBe('kb-prod-hotel'); // trim
    expect(() => map.resolve('unknown')).toThrow(/未映射/);
  });

  it('spaceOf 反查用于审计', () => {
    const map = new NamespaceMap({ flight: 'ns-1' });
    expect(map.spaceOf('ns-1')).toBe('flight');
    expect(map.spaceOf('ns-2')).toBeUndefined();
  });
});

describe('CapabilityAwareRouter（D4 能力感知 + 本地兜底）', () => {
  const keywordOnly: KnowledgeCapabilities = { ...KEYWORD_ONLY_CAPABILITIES, providerName: 'kw' };

  function stub(name: string, caps: KnowledgeCapabilities, chunks: KnowledgeChunk[] = []): RetrievalProvider {
    return { name, capabilities: () => caps, search: async () => chunks };
  }

  function chunk(id: string): KnowledgeChunk {
    return {
      chunkId: id,
      text: 't',
      score: 0.5,
      sourceRef: 'artifact://x',
      embeddingModel: 'm',
      dim: 8,
    };
  }

  it('space 精确命中优先', async () => {
    const local = await seededLibrary();
    const router = new CapabilityAwareRouter({
      local,
      routes: [{ space: 'flight', provider: stub('flight-kb', LOCAL_CAPABILITIES, [chunk('f1')]) }],
    });
    const out = await router.search({ query: 'q', namespace: 'flight' });
    expect(out[0]!.chunkId).toBe('f1');
    expect(router.lastDecision()).toEqual({ providerName: 'flight-kb', reason: 'space' });
  });

  it('mode=semantic 时跳过仅关键词的 route，落到有语义能力的通配 route', async () => {
    const local = await seededLibrary();
    const router = new CapabilityAwareRouter({
      local,
      routes: [
        { provider: stub('kw-only', keywordOnly, [chunk('kw')]) },
        { provider: stub('vector', LOCAL_CAPABILITIES, [chunk('vec')]) },
        { provider: stub('vector2', LOCAL_CAPABILITIES, [chunk('vec2')]) },
      ],
    });
    const out = await router.search({ query: 'q', mode: 'semantic' });
    expect(out[0]!.chunkId).toBe('vec'); // 跳过 kw-only，取第一个满足能力的
    expect(router.lastDecision().reason).toBe('capability');
  });

  it('无 route 可用 → 本地兜底（外部未就绪不阻塞）', async () => {
    const router = new CapabilityAwareRouter({ local: await seededLibrary(), routes: [] });
    const out = await router.search({ query: '退改签' });
    expect(out.length).toBeGreaterThan(0);
    expect(router.lastDecision()).toEqual({ providerName: 'local-fallback', reason: 'fallback' });
  });

  it('外部返回空结果 → 也退本地（索引未灌/命名空间配错的常见症状）', async () => {
    const router = new CapabilityAwareRouter({
      local: await seededLibrary(),
      routes: [{ space: 'flight', provider: stub('empty-kb', LOCAL_CAPABILITIES, []) }],
    });
    const out = await router.search({ query: '退改签', namespace: 'flight' });
    expect(out.length).toBeGreaterThan(0);
    expect(router.lastDecision().reason).toBe('fallback');
  });

  it('requires 门槛不满足则该 route 不参与', async () => {
    const router = new CapabilityAwareRouter({
      local: await seededLibrary(),
      routes: [
        { space: 'flight', provider: stub('kw', keywordOnly, [chunk('kw')]), requires: { semantic: true } },
        { space: 'flight', provider: stub('vec', LOCAL_CAPABILITIES, [chunk('vec')]) },
      ],
    });
    const out = await router.search({ query: 'q', namespace: 'flight' });
    expect(out[0]!.chunkId).toBe('vec');
  });
});

describe('satisfies', () => {
  it('空要求恒满足；列出项必须全为真', () => {
    expect(satisfies(KEYWORD_ONLY_CAPABILITIES, {})).toBe(true);
    expect(satisfies(KEYWORD_ONLY_CAPABILITIES, { keyword: true })).toBe(true);
    expect(satisfies(KEYWORD_ONLY_CAPABILITIES, { semantic: true })).toBe(false);
  });
});

describe('retrieval-policy（F-302 分档）', () => {
  it('AI 驱动阶段关闭检索', () => {
    for (const stage of ['develop', 'code-review', 'test', 'document']) {
      expect(retrievalModeOf(stage)).toBe('closed');
      expect(isRetrievalAllowed(stage)).toBe(false);
    }
  });

  it('人机阶段允许只读检索', () => {
    for (const stage of ['prepare', 'requirement', 'architecture', 'test-strategy']) {
      expect(retrievalModeOf(stage)).toBe('read-only');
      expect(isRetrievalAllowed(stage)).toBe(true);
    }
  });

  it('流程模板可扩关闭集，逃生阀可显式放开', () => {
    expect(isRetrievalAllowed('release', { aiDrivenStages: ['release'] })).toBe(false);
    expect(isRetrievalAllowed('develop', { allowStages: ['develop'] })).toBe(true);
  });
});