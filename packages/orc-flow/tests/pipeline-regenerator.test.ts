/**
 * PipelineRegenerator 单测：pipeline.json 重生成（纯函数，不可变）。
 */
import { describe, expect, it } from 'vitest';
import { PipelineRegenerator, regeneratePipeline } from '../src/pipeline-regenerator.js';
import type { StageState } from '@dlc/contracts';

const REF = { id: 'dlc/default-flow', version: 'v1.0.0' };

function state(status: StageState['status']): StageState {
  return { status, mode: 'ai', artifacts: [], updatedAt: '2026-01-01T00:00:00.000Z' };
}

describe('PipelineRegenerator', () => {
  it('组装 PipelineJson：projectId + templateRef + stages map', () => {
    const stages = { req: state('done'), arch: state('in-progress'), dev: state('pending') };
    const pipeline = regeneratePipeline('pkg-001', REF, stages);
    expect(pipeline.projectId).toBe('pkg-001');
    expect(pipeline.templateRef).toEqual(REF);
    expect(pipeline.stages.req?.status).toBe('done');
    expect(pipeline.stages.arch?.status).toBe('in-progress');
    expect(Object.keys(pipeline.stages)).toEqual(['req', 'arch', 'dev']);
  });

  it('纯函数：不修改输入 stages；返回全新对象', () => {
    const stages = { req: state('done') };
    const pipeline = regeneratePipeline('pkg-001', REF, stages);
    expect(pipeline).not.toBe(stages);
    expect(pipeline.stages.req).not.toBe(stages.req);

    // 修改输出不影响输入
    pipeline.stages.req!.status = 'skipped';
    expect(stages.req?.status).toBe('done');
  });

  it('组件门面与纯函数等价', () => {
    const regen = new PipelineRegenerator();
    const stages = { doc: state('pending') };
    expect(regen.regenerate('pkg-001', REF, stages)).toEqual(
      regeneratePipeline('pkg-001', REF, stages),
    );
  });
});
