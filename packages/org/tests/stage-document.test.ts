/**
 * 缺口② 阶段文档仓储测试：save/get/listByStage/latestByStage。
 * 被测对象：createInMemoryOrgRepository 装配出的 stageDocuments 子仓储。
 */
import { describe, expect, it } from 'vitest';
import { createInMemoryOrgRepository } from '../src/inmemory-org-repository.js';
import type { StageDocument } from '../src/types.js';

function makeDoc(
  id: string,
  overrides: Partial<StageDocument> = {},
): StageDocument {
  return {
    id,
    requirementId: 'req-1',
    stageId: 'requirement',
    title: '需求说明书',
    content: '业务背景……',
    contentType: 'paste',
    uploadedBy: 'u-1',
    uploadedAt: '2025-01-01T00:00:00.000Z',
    version: 'v1',
    ...overrides,
  };
}

describe('StageDocumentRepository (InMemory)', () => {
  it('save/get：完整往返，contentType paste/file 均可', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.stageDocuments.save(makeDoc('d1'));
    await repo.stageDocuments.save(
      makeDoc('d2', { contentType: 'file', title: '架构方案.pdf', content: 'PDF 文本', version: 'v2' }),
    );

    expect(await repo.stageDocuments.get('d1')).toEqual({
      ...makeDoc('d1'),
      docType: 'default',
      docKey: 'd1',
      docName: '需求说明书',
    });
    expect((await repo.stageDocuments.get('d2'))?.contentType).toBe('file');
    expect(await repo.stageDocuments.get('missing')).toBeUndefined();
  });

  it('docType/docKey/docName：新语义字段保存并读回（多类型/多篇演进）', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.stageDocuments.save(
      makeDoc('d1', {
        docType: 'schema-doc',
        docKey: 'doc-1',
        docName: '需求 Schema',
        version: 'v1',
      }),
    );
    await repo.stageDocuments.save(
      makeDoc('d2', {
        docType: 'schema-doc',
        docKey: 'doc-1',
        docName: '需求 Schema',
        version: 'v2',
      }),
    );
    await repo.stageDocuments.save(
      makeDoc('d3', {
        docType: 'spec-doc',
        docKey: 'doc-2',
        docName: '需求 Spec',
        version: 'v1',
      }),
    );

    const got = await repo.stageDocuments.get('d1');
    expect(got?.docType).toBe('schema-doc');
    expect(got?.docKey).toBe('doc-1');
    expect(got?.docName).toBe('需求 Schema');
    expect(got?.version).toBe('v1');

    // 按 docType/docKey 分组（前端展示基础）：同 docKey 版本链 + 不同类型隔离
    const all = await repo.stageDocuments.listByStage('req-1', 'requirement');
    expect(all.filter((d) => d.docType === 'schema-doc' && d.docKey === 'doc-1')).toHaveLength(2);
    expect(all.filter((d) => d.docType === 'spec-doc')).toHaveLength(1);
  });

  it('listByStage：按 requirementId + stageId 过滤，跨需求/跨阶段隔离', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.stageDocuments.save(makeDoc('d1'));
    await repo.stageDocuments.save(makeDoc('d2', { id: 'd2', uploadedAt: '2025-01-02T00:00:00.000Z', version: 'v2' }));
    // 同需求不同阶段 / 同阶段不同需求
    await repo.stageDocuments.save(makeDoc('d3', { id: 'd3', stageId: 'architecture' }));
    await repo.stageDocuments.save(makeDoc('d4', { id: 'd4', requirementId: 'req-2' }));

    const docs = await repo.stageDocuments.listByStage('req-1', 'requirement');
    expect(docs.map((d) => d.id)).toEqual(['d2', 'd1']); // 新→旧
    expect(await repo.stageDocuments.listByStage('req-1', 'architecture')).toHaveLength(1);
    expect(await repo.stageDocuments.listByStage('req-2', 'requirement')).toHaveLength(1);
  });

  it('latestByStage：返回该阶段最新一条（uploadedAt 最大）；无记录 → undefined', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.stageDocuments.save(makeDoc('d1'));
    await repo.stageDocuments.save(makeDoc('d2', { uploadedAt: '2025-01-03T00:00:00.000Z', version: 'v3' }));
    await repo.stageDocuments.save(makeDoc('d3', { uploadedAt: '2025-01-02T00:00:00.000Z', version: 'v2' }));

    const latest = await repo.stageDocuments.latestByStage('req-1', 'requirement');
    expect(latest?.id).toBe('d2');
    expect(latest?.version).toBe('v3');

    expect(await repo.stageDocuments.latestByStage('req-1', 'architecture')).toBeUndefined();
  });

  it('追加式历史：每次上传生成新记录，不覆盖旧版本', async () => {
    const repo = createInMemoryOrgRepository();
    await repo.stageDocuments.save(makeDoc('d1', { version: 'v1' }));
    await repo.stageDocuments.save(makeDoc('d2', { version: 'v2' }));

    const all = await repo.stageDocuments.listByStage('req-1', 'requirement');
    expect(all).toHaveLength(2);
    expect(all.map((d) => d.version)).toEqual(['v2', 'v1']);
  });
});
