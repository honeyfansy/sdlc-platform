import { describe, expect, it } from 'vitest';
import {
  InMemoryKnowledgeLibrary,
  type KnowledgeEntry,
  type KnowledgeImportItem,
} from './index.js';

function makeEntry(over: Partial<KnowledgeEntry> = {}): KnowledgeEntry {
  return {
    id: 'kb-1',
    title: '测试知识',
    content: '内容',
    type: 'guideline',
    space: 'flight',
    tags: ['a', 'b'],
    sourceRef: 'artifact:doc-1',
    confidence: 0.8,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

describe('InMemoryKnowledgeLibrary', () => {
  it('save/get/list：按 space/type 过滤', async () => {
    const lib = new InMemoryKnowledgeLibrary();
    await lib.save(makeEntry({ id: 'k1', title: 'A', space: 'flight', type: 'guideline' }));
    await lib.save(makeEntry({ id: 'k2', title: 'B', space: 'hotel', type: 'pattern' }));

    expect((await lib.get('k1'))?.title).toBe('A');
    expect(await lib.get('nope')).toBeUndefined();
    expect(await lib.list({ space: 'flight' })).toHaveLength(1);
    expect(await lib.list({ type: 'pattern' })).toHaveLength(1);
    expect(await lib.list()).toHaveLength(2);
  });

  it('search：关键词命中 title/content/tags，大小写不敏感；空串返回空', async () => {
    const lib = new InMemoryKnowledgeLibrary();
    await lib.save(
      makeEntry({ id: 'k1', title: '机票改签规则', content: '允许免费改签一次', tags: ['flight'] }),
    );
    await lib.save(makeEntry({ id: 'k2', title: '酒店入住', content: '下午 2 点后入住', tags: ['hotel'] }));

    expect(await lib.search('改签')).toHaveLength(1);
    expect(await lib.search('FLIGHT')).toHaveLength(1);
    expect(await lib.search('入住')).toHaveLength(1);
    expect(await lib.search('不存在的词')).toHaveLength(0);
    expect(await lib.search('   ')).toHaveLength(0);
  });

  it('writeBack add：新增条目并带 id/createdAt/updatedAt', async () => {
    const lib = new InMemoryKnowledgeLibrary();
    const e = await lib.writeBack({
      action: 'add',
      title: '新知识',
      content: '正文',
      space: 'flight',
      sourceRef: 'artifact:doc-2',
      confidence: 0.7,
    });

    expect(e.id).toBeTruthy();
    expect(e.title).toBe('新知识');
    expect(e.type).toBe('general');
    expect(e.createdAt).toBeTruthy();
    expect(e.updatedAt).toBeTruthy();
    expect(await lib.list()).toHaveLength(1);
  });

  it('writeBack update：按 entryId 版本覆盖、保留 id/createdAt、刷新 updatedAt、不新增', async () => {
    const lib = new InMemoryKnowledgeLibrary();
    await lib.save(makeEntry({ id: 'k1', title: '旧标题', content: '旧内容' }));

    const updated = await lib.writeBack({
      action: 'update',
      entryId: 'k1',
      title: '新标题',
      content: '新内容',
      space: 'flight',
      sourceRef: 'artifact:doc-3',
    });

    expect(updated.id).toBe('k1');
    expect(updated.title).toBe('新标题');
    expect(updated.content).toBe('新内容');
    expect(updated.createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(updated.updatedAt).not.toBe('2026-01-01T00:00:00.000Z');
    expect(await lib.list()).toHaveLength(1); // 覆盖不新增
    await expect(
      lib.writeBack({ action: 'update', entryId: 'no-such', title: 'x', content: 'y', space: 's', sourceRef: 'r' }),
    ).rejects.toThrow('知识条目不存在');
  });

  it('writeBack merge：同 title+space 覆盖合并（保留原 sourceRef、tags 并集），不存在则新增', async () => {
    const lib = new InMemoryKnowledgeLibrary();
    await lib.save(
      makeEntry({ id: 'k1', title: '合并主题', space: 'flight', sourceRef: 'src-old', tags: ['a'], content: 'v1' }),
    );

    const merged = await lib.writeBack({
      action: 'merge',
      title: '合并主题',
      space: 'flight',
      content: 'v2 内容',
      sourceRef: 'src-new',
      tags: ['b'],
    });

    expect(merged.id).toBe('k1');
    expect(merged.content).toBe('v2 内容');
    expect(merged.sourceRef).toBe('src-old'); // 合并保留原来源引用
    expect(merged.tags).toEqual(['a', 'b']); // tags 并集
    expect(await lib.list()).toHaveLength(1);

    // 同 title+space 不存在 → 按 add 新增
    const created = await lib.writeBack({
      action: 'merge',
      title: '全新主题',
      space: 'hotel',
      content: 'x',
      sourceRef: 'src-3',
    });
    expect(created.id).not.toBe('k1');
    expect(await lib.list()).toHaveLength(2);
  });

  it('submitImport + importQueue + approveImport：入队 → 清洗 + 人工 Gate 批准入库', async () => {
    const lib = new InMemoryKnowledgeLibrary();
    const items: KnowledgeImportItem[] = [
      {
        id: 'imp-1',
        title: '部署指南',
        content: '访问 http://internal/jenkins 且 project=flight 配置',
        space: 'dlc-common',
        source: 'docs/wiki',
        confidence: 0.9,
      },
      {
        id: 'imp-2',
        title: '回滚指南',
        content: '回滚命令说明',
        space: 'dlc-common',
        source: 'docs/wiki',
        confidence: 0.8,
      },
    ];

    const ids = await lib.submitImport(items);
    expect(ids).toEqual(['imp-1', 'imp-2']);
    expect(await lib.importQueue()).toHaveLength(2);

    const approved = await lib.approveImport(['imp-1', 'imp-2']);
    expect(approved).toHaveLength(2);
    expect(approved[0].content).not.toContain('project=flight');
    expect(approved[0].content).not.toContain('http://internal');
    expect(approved[0].sourceRef).toBe('docs/wiki');
    expect(approved[0].type).toBe('general');

    // 批准后队列清空、重复批准幂等、条目已入库
    expect(await lib.importQueue()).toHaveLength(0);
    expect(await lib.approveImport(['imp-1'])).toHaveLength(0);
    expect(await lib.list()).toHaveLength(2);
  });

  it('sampleAudit：确定性 10% 抽检（同 id 恒同结果，比例约 10%）', async () => {
    const lib = new InMemoryKnowledgeLibrary();
    const items: KnowledgeImportItem[] = Array.from({ length: 100 }, (_, i) => ({
      id: `imp-${String(i).padStart(3, '0')}`,
      title: `知识 ${i}`,
      content: '正文',
      space: 'flight',
      source: 'docs/wiki',
      confidence: 0.5,
    }));
    await lib.submitImport(items);

    const a = await lib.sampleAudit(0.1);
    const b = await lib.sampleAudit(0.1);

    expect(a.length).toBeGreaterThan(0);
    expect(a.length).toBeLessThan(30);
    expect(a.map((x) => x.id)).toEqual(b.map((x) => x.id)); // 确定性：两次调用结果一致
    expect(a.every((x) => x.status === 'pending' || x.status === undefined)).toBe(true);
  });

  it('searchSemantic：同义词命中（中英同义），无关条目不返回', async () => {
    const lib = new InMemoryKnowledgeLibrary();
    await lib.save(makeEntry({ id: 'k1', title: '机票改签', content: '允许免费改签一次', tags: ['flight'] }));
    await lib.save(makeEntry({ id: 'k2', title: '退票流程', content: '未出行可退票', tags: ['flight'] }));

    // 中文同义：变更 ↔ 改签
    expect((await lib.searchSemantic('变更')).map((e) => e.id)).toEqual(['k1']);
    // 英文同义：reschedule ↔ 改签 / refund ↔ 退票
    expect((await lib.searchSemantic('reschedule')).map((e) => e.id)).toEqual(['k1']);
    expect((await lib.searchSemantic('refund')).map((e) => e.id)).toEqual(['k2']);
    // 无关联词 → 空
    expect(await lib.searchSemantic('行李')).toHaveLength(0);
    expect(await lib.searchSemantic('   ')).toHaveLength(0);
  });

  it('searchSemantic：按相关度排序（标题命中 > 仅内容命中）', async () => {
    const lib = new InMemoryKnowledgeLibrary();
    await lib.save(makeEntry({ id: 'title-hit', title: '机票改签规则', content: '改签说明', tags: ['flight'] }));
    await lib.save(makeEntry({ id: 'content-only', title: '酒店政策', content: '改签说明', tags: ['hotel'] }));

    const ids = (await lib.searchSemantic('改签')).map((e) => e.id);
    expect(ids).toEqual(['title-hit', 'content-only']);
  });

  it('search() 保持字面关键词检索（向后兼容）：同义词不扩展、大小写不敏感', async () => {
    const lib = new InMemoryKnowledgeLibrary();
    await lib.save(makeEntry({ id: 'k1', title: '机票改签', content: '允许免费改签一次', tags: ['flight'] }));

    // 字面无「变更」→ 关键词检索不命中（语义检索才命中，见上）
    expect(await lib.search('变更')).toHaveLength(0);
    expect(await lib.search('改签')).toHaveLength(1);
    expect(await lib.search('FLIGHT')).toHaveLength(1);
  });
});
