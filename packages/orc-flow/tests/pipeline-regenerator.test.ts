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
    const stages = { requirement: state('done'), architecture: state('in-progress'), develop: state('pending') };
    const pipeline = regeneratePipeline('pkg-001', REF, stages);
    expect(pipeline.projectId).toBe('pkg-001');
    expect(pipeline.templateRef).toEqual(REF);
    expect(pipeline.stages.requirement?.status).toBe('done');
    expect(pipeline.stages.architecture?.status).toBe('in-progress');
    expect(Object.keys(pipeline.stages)).toEqual(['requirement', 'architecture', 'develop']);
  });

  it('纯函数：不修改输入 stages；返回全新对象', () => {
    const stages = { requirement: state('done') };
    const pipeline = regeneratePipeline('pkg-001', REF, stages);
    expect(pipeline).not.toBe(stages);
    expect(pipeline.stages.requirement).not.toBe(stages.requirement);

    // 修改输出不影响输入
    pipeline.stages.requirement!.status = 'skipped';
    expect(stages.requirement?.status).toBe('done');
  });

  it('组件门面与纯函数等价', () => {
    const regen = new PipelineRegenerator();
    const stages = { document: state('pending') };
    expect(regen.regenerate('pkg-001', REF, stages)).toEqual(
      regeneratePipeline('pkg-001', REF, stages),
    );
  });
});
