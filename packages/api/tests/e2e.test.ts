/**
 * I1 端到端集成测试：主链路走通（M2 里程碑核心验证）。
 *
 * 验证：assemble 组合根 → FlowEngineImpl.start（DAG 调度 + 默认模板八阶段）→
 * 人机/必做阶段（prepare/requirement/architecture/test-strategy/test-case）挂 needs-review →
 * submitDecision(approve) 驱动循环推进 → 机器阶段（develop/test/document）自动完成 →
 * pipeline.json 反映全部 done。
 *
 * 说明：test-case 默认带 ac-mapping-coverage（B1 覆盖率门禁），MVP MockToolExecutor
 * 不产出 coverage 输入 → 该规则按 report-only 标红（flag）不阻断（V1 语义）。
 */
import { describe, it, expect } from 'vitest';
import { assemble, MockToolExecutor } from '../src/compose.js';
import type { ArtifactRef, StageResult } from '@dlc/contracts';

function makeArtifact(artifactId: string, stage: string, type: ArtifactRef['type']): ArtifactRef {
  return {
    artifactId,
    type,
    stage,
    version: 'v1',
    uri: `artifacts/${stage}/${artifactId}@v1`,
    checksum: `sha256:${artifactId}`,
    producedBy: 'mock-executor',
    metaHeader: {
      type,
      stage,
      generated_at: '2026-08-29T00:00:00.000Z',
      contractVersion: 'v1',
      based_on: {},
    },
  };
}

function success(stage: string, type: ArtifactRef['type']): StageResult {
  return {
    status: 'SUCCESS',
    artifacts: [makeArtifact(`${stage}@v1`, stage, type)],
    metrics: { tokens: 0, durationMs: 0, retries: 0 },
  };
}

/** 默认模板八阶段产物（type 取契约枚举内值；charter/test-result 暂未含，用占位）。 */
function makeTool(): MockToolExecutor {
  return new MockToolExecutor({
    prepare: success('prepare', 'req-doc'),
    requirement: success('requirement', 'req-doc'),
    architecture: success('architecture', 'arch-doc'),
    'test-strategy': success('test-strategy', 'test-strategy'),
    'test-case': success('test-case', 'test-case'),
    develop: success('develop', 'code'),
    test: success('test', 'doc'),
    document: success('document', 'doc'),
  });
}

function approve(reviewer = 'qa') {
  return { decision: 'approve' as const, reviewer, comment: 'ok', timestamp: '2026-08-29T00:00:00.000Z' };
}

const TERMINAL = new Set(['done', 'skipped']);

describe('I1 端到端：主链路', () => {
  it('start → 驱动循环 approve → 机器阶段自动完成 → pipeline 全部终态', async () => {
    const { flowEngine } = await assemble({ toolExecutor: makeTool() });

    const start = await flowEngine.start({ projectId: 'pkg-e2e' });
    expect(start.alreadyRunning).toBe(false);

    // 二次 start → 防双跑
    const again = await flowEngine.start({ projectId: 'pkg-e2e' });
    expect(again.alreadyRunning).toBe(true);

    // 驱动循环：反复 approve 所有 needs-review 阶段，直到全部终态
    let pipeline = flowEngine.getPipeline('pkg-e2e');
    let guard = 0;
    while (guard < 50) {
      const pending = Object.entries(pipeline.stages).filter(([, s]) => s.status === 'needs-review');
      if (pending.length === 0) break;
      for (const [stageId] of pending) {
        await flowEngine.submitDecision({
          requestId: `req-${++guard}`,
          projectId: 'pkg-e2e',
          stageId,
          decision: approve(),
        });
      }
      pipeline = flowEngine.getPipeline('pkg-e2e');
    }

    // 所有阶段终态（done/skipped），无 blocked/failed 卡死
    for (const [stageId, s] of Object.entries(pipeline.stages)) {
      expect(TERMINAL.has(s.status), `${stageId}=${s.status}（应 done/skipped）`).toBe(true);
    }

    // 机器阶段产物可见；覆盖率门禁 report-only 不阻断（gateReport 非 block）
    expect(pipeline.stages['develop']?.artifacts[0]?.type).toBe('code');
    expect(pipeline.stages['test-case']?.gateReport?.decision).not.toBe('block');
  });

  it('reject/request-changes 打回循环：attempts+1 并重入 needs-review', async () => {
    const { flowEngine } = await assemble({ toolExecutor: makeTool() });

    await flowEngine.start({ projectId: 'pkg-reject' });
    // prepare 打回一次（重执行后再次挂起等待）
    await flowEngine.submitDecision({
      requestId: 'req-1',
      projectId: 'pkg-reject',
      stageId: 'prepare',
      decision: { decision: 'request-changes', reviewer: 'qa', comment: '补术语表', timestamp: '2026-08-29T00:00:00.000Z' },
    });

    const pipeline = flowEngine.getPipeline('pkg-reject');
    expect(pipeline.stages['prepare']?.status).toBe('needs-review');
    expect(pipeline.stages['prepare']?.failure?.attempts).toBeGreaterThanOrEqual(1);
  });
});
