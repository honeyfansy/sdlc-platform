/**
 * RoutingKnowledgeLibrary 单元测试（纯 InMemory 实例作 routes/fallback，无外部依赖）。
 *
 * 覆盖（验证清单）：
 *  - 按 space 路由命中：save/writeBack/submitImport 落到对应 route 实现（space 隔离）；
 *  - 未命中 → fallback（含平台级空间语义：routes 不含该 space 即自然走 fallback）；
 *  - space 缺失/空白 → 抛错（list/count 缺 filter.space、save 空 space）；
 *  - get/search/searchSemantic/importQueue/approveImport/sampleAudit 多路由 → 抛错（要求显式 space）；
 *  - 仅 fallback（routes 空）→ 无 space 方法直接转发 fallback（等价未启用分流）；
 *  - 显式 space 窄能力：getInSpace / searchInSpace 命中路由与 fallback；
 *    importQueueInSpace / approveImportInSpace / sampleAuditInSpace 命中路由、按 space 隔离、空白 space 抛错；
 *  - submitImport 取首 item space 整批转发、空数组直接返回 []。
 */
import { describe, expect, it } from 'vitest';
import {
  InMemoryKnowledgeLibrary,
  RoutingKnowledgeLibrary,
  type KnowledgeEntry,
  type KnowledgeImportItem,
  type KnowledgeWriteBack,
} from './index.js';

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

function makeWriteBack(over: Partial<KnowledgeWriteBack> = {}): KnowledgeWriteBack {
  return {
    action: 'add',
    title: '新知识',
    content: '正文',
    space: 'flight',
    sourceRef: 'artifact:doc-2',
    ...over,
  };
}

function makeImportItem(over: Partial<KnowledgeImportItem> = {}): KnowledgeImportItem {
  return {
    id: 'imp-1',
    title: '导入知识',
    content: '正文',
    space: 'flight',
    source: 'docs/1.md',
    confidence: 0.9,
    ...over,
  };
}

/** 带前置 space 条目的 InMemory 实例（routes/fallback 用）。 */
async function seeded(space: string, ids: string[]): Promise<InMemoryKnowledgeLibrary> {
  const lib = new InMemoryKnowledgeLibrary();
  for (const id of ids) {
    await lib.save(makeEntry({ id, space, title: `${space}-${id}` }));
  }
  return lib;
}

describe('RoutingKnowledgeLibrary', () => {
  it('按 space 路由命中 + 未命中走 fallback（routes 不含该 space 即自然回退）', async () => {
    const flight = await seeded('flight', ['f1', 'f2']);
    const hotel = await seeded('hotel', ['h1']);
    const fallback = await seeded('dlc-learning', ['l1']); // 平台级空间模拟（如 learning 闭环）
    const routing = new RoutingKnowledgeLibrary({
      routes: [
        { space: ' flight ', library: flight }, // 构造期 trim：带空白也精确命中 'flight'
        { space: 'hotel', library: hotel },
      ],
      fallback,
    });

    // save 落到对应实现（space 隔离：flight 库内只有 flight 条目）
    await routing.save(makeEntry({ id: 'f3', space: 'flight', title: '新机票知识' }));
    expect((await flight.list({ space: 'flight' })).map((e) => e.id)).toEqual(['f1', 'f2', 'f3']);
    expect(await fallback.list({ space: 'dlc-learning' })).toHaveLength(1);

    // list/count 未命中 → fallback（dlc-learning 平台空间不参与 team 路由）
    expect((await routing.list({ space: 'dlc-learning' })).map((e) => e.id)).toEqual(['l1']);
    expect(await routing.count({ space: 'dlc-learning' })).toBe(1);
    expect((await routing.list({ space: 'hotel' })).map((e) => e.id)).toEqual(['h1']);

    // writeBack 按 w.space 路由
    await routing.writeBack(makeWriteBack({ space: 'hotel', title: '酒店新知识' }));
    expect(await hotel.count({ space: 'hotel' })).toBe(2);
  });

  it('space 缺失/空白 → 抛错（list/count 无 filter.space、save 空 space）', async () => {
    const fallback = new InMemoryKnowledgeLibrary();
    const routing = new RoutingKnowledgeLibrary({ routes: [], fallback });

    await expect(routing.list()).rejects.toThrow(/space 必填/);
    await expect(routing.list({ type: 'guideline' })).rejects.toThrow(/space 必填/);
    await expect(routing.count()).rejects.toThrow(/space 必填/);
    await expect(routing.save(makeEntry({ space: '  ' }))).rejects.toThrow(/space 必填/);
  });

  it('get/search/searchSemantic 多路由 → 抛错要求显式 space；仅 fallback → 直接转发', async () => {
    const flight = new InMemoryKnowledgeLibrary();
    const fallback = new InMemoryKnowledgeLibrary();
    await fallback.save(
      makeEntry({
        id: 'l1',
        space: 'dlc-learning',
        title: '酒店入住知识',
        content: '下午两点后可入住',
        tags: ['hotel'],
      }),
    );

    // 多路由：无 space 参数方法无法定位 → 抛错（不转发，即使目标条目存在于 fallback）
    const multi = new RoutingKnowledgeLibrary({
      routes: [{ space: 'flight', library: flight }],
      fallback,
    });
    await expect(multi.get('l1')).rejects.toThrow(/space/);
    await expect(multi.search('酒店')).rejects.toThrow(/space/);
    await expect(multi.searchSemantic('hotel')).rejects.toThrow(/space/);
    await expect(multi.importQueue()).rejects.toThrow(/space/);
    await expect(multi.approveImport(['imp-1'])).rejects.toThrow(/space/);
    await expect(multi.sampleAudit()).rejects.toThrow(/space/);

    // 仅 fallback（routes 空 = 未启用分流）：无 space 方法直接转发 fallback
    const solo = new RoutingKnowledgeLibrary({ routes: [], fallback });
    expect((await solo.get('l1'))?.id).toBe('l1');
    expect(await solo.search('酒店')).toHaveLength(1);
    expect(await solo.searchSemantic('hotel')).toHaveLength(1); // 同义词组 'hotel'↔'酒店'
    expect(await solo.importQueue()).toEqual([]);
    expect(await solo.approveImport([])).toEqual([]);
    expect(await solo.sampleAudit()).toEqual([]);
    expect((await solo.list({ space: 'dlc-learning' })).map((e) => e.id)).toEqual(['l1']);
  });

  it('显式 space 窄能力：getInSpace / searchInSpace 命中路由与 fallback', async () => {
    const flight = await seeded('flight', ['f1']);
    const fallback = await seeded('dlc-learning', ['l1']);
    const routing = new RoutingKnowledgeLibrary({
      routes: [{ space: 'flight', library: flight }],
      fallback,
    });

    expect((await routing.getInSpace('flight', 'f1'))?.id).toBe('f1');
    expect(await routing.getInSpace('flight', 'l1')).toBeUndefined(); // flight 库内无 l1
    expect((await routing.getInSpace('dlc-learning', 'l1'))?.id).toBe('l1');
    expect((await routing.searchInSpace('flight', 'f1'))[0]?.id).toBe('f1');
    expect(await routing.searchInSpace('flight', 'l1')).toHaveLength(0); // 不跨实现合并
    expect((await routing.searchInSpace('dlc-learning', 'l1'))[0]?.id).toBe('l1');
    await expect(routing.getInSpace(' ', 'f1')).rejects.toThrow(/space 必填/);
  });

  it('显式 space 窄能力（import 三方法）：importQueueInSpace / approveImportInSpace / sampleAuditInSpace 命中路由与隔离', async () => {
    const flight = new InMemoryKnowledgeLibrary();
    const hotel = new InMemoryKnowledgeLibrary();
    const fallback = new InMemoryKnowledgeLibrary();
    const routing = new RoutingKnowledgeLibrary({
      routes: [
        { space: 'flight', library: flight },
        { space: 'hotel', library: hotel },
      ],
      fallback,
    });

    // 各 space 分别入队（submitImport 按「同批同 space」约定整批路由，故按 space 拆分批次）
    await routing.submitImport([
      makeImportItem({ id: 'imp-f1', space: 'flight' }),
      makeImportItem({ id: 'imp-f2', space: 'flight' }),
    ]);
    await routing.submitImport([makeImportItem({ id: 'imp-h1', space: 'hotel' })]);
    await routing.submitImport([makeImportItem({ id: 'imp-l1', space: 'dlc-learning' })]);

    // importQueueInSpace：只看到目标实现队列，不跨实现合并
    expect((await routing.importQueueInSpace('flight')).map((i) => i.id)).toEqual(['imp-f1', 'imp-f2']);
    expect((await routing.importQueueInSpace('hotel')).map((i) => i.id)).toEqual(['imp-h1']);
    expect((await routing.importQueueInSpace('dlc-learning')).map((i) => i.id)).toEqual(['imp-l1']);

    // approveImportInSpace：批准只落该 space 实现（隔离，其余实现队列不受影响）
    const approved = await routing.approveImportInSpace('flight', ['imp-f1']);
    expect(approved).toHaveLength(1);
    expect(approved[0]?.title).toBe('导入知识');
    expect((await flight.importQueue()).map((i) => i.id)).toEqual(['imp-f2']); // imp-f1 已批准出队
    expect((await hotel.importQueue()).map((i) => i.id)).toEqual(['imp-h1']); // hotel 不受影响
    expect((await fallback.importQueue()).map((i) => i.id)).toEqual(['imp-l1']);
    // 重复批准幂等（InMemory 语义：已批准跳过），不重复入库
    expect(await routing.approveImportInSpace('flight', ['imp-f1'])).toHaveLength(0);

    // sampleAuditInSpace：rate>=1 → 全量抽检该 space 待审核项（含路由命中与 fallback）
    expect((await routing.sampleAuditInSpace('hotel', 1)).map((i) => i.id)).toEqual(['imp-h1']);
    expect((await routing.sampleAuditInSpace('dlc-learning', 1)).map((i) => i.id)).toEqual(['imp-l1']);
    expect(await routing.sampleAuditInSpace('flight', 1)).toHaveLength(1); // 只剩 imp-f2

    // 空白 space → 抛错（resolve 语义与其它 scoped 方法一致）
    await expect(routing.importQueueInSpace('  ')).rejects.toThrow(/space 必填/);
    await expect(routing.approveImportInSpace('  ', ['imp-f2'])).rejects.toThrow(/space 必填/);
    await expect(routing.sampleAuditInSpace('  ', 1)).rejects.toThrow(/space 必填/);
  });

  it('submitImport 取首 item space 整批转发；空数组直接返回 []', async () => {
    const flight = new InMemoryKnowledgeLibrary();
    const hotel = new InMemoryKnowledgeLibrary();
    const fallback = new InMemoryKnowledgeLibrary();
    const routing = new RoutingKnowledgeLibrary({
      routes: [
        { space: 'flight', library: flight },
        { space: 'hotel', library: hotel },
      ],
      fallback,
    });

    // 空数组：直接返回 []，不落到任何实现
    expect(await routing.submitImport([])).toEqual([]);

    // 首 item space 决定路由目标（同批应同 space；测试异构时以首项为准）
    const ids = await routing.submitImport([
      makeImportItem({ id: 'imp-flight', space: 'flight' }),
      makeImportItem({ id: 'imp-flight-2', space: 'flight' }),
    ]);
    expect(ids).toEqual(['imp-flight', 'imp-flight-2']);
    expect((await flight.importQueue()).map((i) => i.id)).toEqual(['imp-flight', 'imp-flight-2']);
    expect(await hotel.importQueue()).toHaveLength(0);
    // 平台空间 → fallback（如 learning 闭环）
    const learningIds = await routing.submitImport([makeImportItem({ id: 'imp-l', space: 'dlc-learning' })]);
    expect(learningIds).toEqual(['imp-l']);
    expect((await fallback.importQueue()).map((i) => i.id)).toEqual(['imp-l']);
  });

  it('构造校验：routes 中空白 space 直接抛错（fail fast）', () => {
    expect(
      () =>
        new RoutingKnowledgeLibrary({
          routes: [{ space: '  ', library: new InMemoryKnowledgeLibrary() }],
          fallback: new InMemoryKnowledgeLibrary(),
        }),
    ).toThrow(/routes\[0\]\.space 不能为空/);
  });
});
