/**
 * PipelineStateStore 内存实现单测（无 DB）：save/load/list 往返 + 快照隔离（深拷贝）。
 * Postgres 实现的真实库集成测试见 tests/postgres-pipeline-state-store.test.ts。
 */
import { describe, expect, it } from 'vitest';
import type { PipelineJson } from '@dlc/contracts';
import { InMemoryPipelineStateStore } from '../src/pipeline-state-store.js';

/** 构造一个含嵌套结构（artifacts/gateReport/failure/basedOn/l3BlockStreak）的 PipelineJson 快照。 */
function makePipeline(projectId: string, status: 'needs-review' | 'done' = 'done'): PipelineJson {
  return {
    projectId,
    templateRef: { id: 'dlc/default-flow', version: 'v1.0.0' },
    stages: {
      prepare: {
        status: 'done',
        mode: 'manual',
        artifacts: [
          {
            artifactId: 'prepare:primary',
            type: 'req-doc',
            stage: 'prepare',
            version: 'v1',
            uri: 'mock://prepare/v1',
            checksum: 'sha256:mock-prepare',
            metaHeader: {
              type: 'req-doc',
              stage: 'prepare',
              generated_at: '2026-01-01T00:00:00.000Z',
              contractVersion: 'v1',
              based_on: {},
            },
          },
        ],
        gateReport: { decision: 'pass', decidedBy: 'l1', l1: { passed: true, errors: [] } },
        basedOn: { upstream: 'start' },
        l3BlockStreak: 0,
        updatedAt: '2026-01-01T00:00:01.000Z',
      },
      develop: {
        status,
        mode: 'ai',
        artifacts: [],
        ...(status === 'needs-review'
          ? { failure: { code: 'REQUEST_CHANGES', reason: '待人工确认', retryable: true, attempts: 1 } }
          : {}),
        prevStatus: status === 'needs-review' ? 'in-progress' : undefined,
        basedOn: { req: 'req@v1' },
        updatedAt: '2026-01-01T00:00:02.000Z',
      },
    },
  };
}

describe('InMemoryPipelineStateStore（MVP 内存实现）', () => {
  it('save→load 往返一致：深层嵌套（artifacts/gateReport/failure/basedOn/l3BlockStreak）完整保留', async () => {
    const store = new InMemoryPipelineStateStore();
    const pipeline = makePipeline('p-001', 'needs-review');

    await store.save('p-001', pipeline);
    const got = await store.load('p-001');

    expect(got).toEqual(pipeline);
    expect(got?.stages.prepare?.gateReport).toEqual({
      decision: 'pass',
      decidedBy: 'l1',
      l1: { passed: true, errors: [] },
    });
    expect(got?.stages.develop?.failure?.attempts).toBe(1);
    expect(got?.stages.develop?.prevStatus).toBe('in-progress');
  });

  it('同 projectId 覆盖保存：load 返回最新快照，行数语义为 1', async () => {
    const store = new InMemoryPipelineStateStore();
    await store.save('p-001', makePipeline('p-001', 'needs-review'));
    await store.save('p-001', makePipeline('p-001', 'done'));

    expect((await store.load('p-001'))?.stages.develop?.status).toBe('done');
    expect((await store.list()).length).toBe(1); // 仍是同一 project
  });

  it('load 不存在返回 undefined；list 返回全部已存 projectId', async () => {
    const store = new InMemoryPipelineStateStore();
    expect(await store.load('unknown')).toBeUndefined();

    await store.save('a-1', makePipeline('a-1'));
    await store.save('b-2', makePipeline('b-2'));
    const ids = await store.list();
    expect(ids).toHaveLength(2);
    expect(ids).toEqual(expect.arrayContaining(['a-1', 'b-2']));
  });

  it('快照隔离：save 后修改调用方 pipeline 不影响已存快照（深拷贝投影）', async () => {
    const store = new InMemoryPipelineStateStore();
    const pipeline = makePipeline('p-iso', 'needs-review');
    await store.save('p-iso', pipeline);

    // 调用方后续变更 stages（模拟引擎继续推进）——已存快照必须保持 save 时形态。
    pipeline.stages.develop = { ...pipeline.stages.develop!, status: 'done', updatedAt: '2026-01-01T00:00:99.000Z' };
    const got = await store.load('p-iso');
    expect(got?.stages.develop?.status).toBe('needs-review'); // 仍为 save 时的形态
    expect(got?.stages.develop?.prevStatus).toBe('in-progress');
    expect(got).toEqual(makePipeline('p-iso', 'needs-review'));
  });
});
