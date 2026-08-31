import { describe, expect, it, vi } from 'vitest';
import type { ArtifactQualityEntry } from '@dlc/contracts-internal';
import {
  InMemoryQualityArchive,
  buildRequirementEvaluation,
  determineRequirementPriority,
  type LearningKnowledgeWriter,
  type OptimizationDecisionRecord,
  type RequirementEvaluation,
} from './index.js';

function makeEntry(over: Partial<ArtifactQualityEntry>): ArtifactQualityEntry {
  return {
    projectId: 'req-1',
    stageId: 'requirements',
    artifactId: 'artifact-1',
    traceId: 'trace-1',
    outcome: 'done',
    timestamp: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

/** 记录 n 条同需求产物质量（需求即项目：projectId）。 */
async function record(archive: InMemoryQualityArchive, entries: ArtifactQualityEntry[]): Promise<void> {
  for (const e of entries) await archive.recordArtifactQuality(e);
}

describe('determineRequirementPriority（确定性判定）', () => {
  it('failed>0 → high（即使 avgBhs 不低）', () => {
    expect(determineRequirementPriority({ failed: 1, blocked: 0, total: 3 }, 80)).toBe('high');
  });

  it('avgBhs<60 → high；恰好 60 不触发', () => {
    expect(determineRequirementPriority({ failed: 0, blocked: 0, total: 3 }, 59)).toBe('high');
    expect(determineRequirementPriority({ failed: 0, blocked: 0, total: 3 }, 60)).toBe('low');
  });

  it('blocked 占比>50% → medium；恰好 0.5 不算「多」', () => {
    expect(determineRequirementPriority({ failed: 0, blocked: 2, total: 3 }, 80)).toBe('medium');
    expect(determineRequirementPriority({ failed: 0, blocked: 1, total: 2 }, 80)).toBe('low');
  });

  it('全部 done / 无 bhsScore → low', () => {
    expect(determineRequirementPriority({ failed: 0, blocked: 0, total: 1 }, 100)).toBe('low');
    expect(determineRequirementPriority({ failed: 0, blocked: 0, total: 1 })).toBe('low');
    expect(determineRequirementPriority({ failed: 0, blocked: 0, total: 0 })).toBe('low');
  });
});

describe('evaluateRequirement（按需求评估）', () => {
  it('按需求聚合产物质量：byStage / avgBhs / failureRate / suggestions 正确', async () => {
    const archive = new InMemoryQualityArchive();
    await record(archive, [
      makeEntry({ projectId: 'req-1', stageId: 'requirements', outcome: 'done', bhsScore: 90, artifactId: 'a1' }),
      makeEntry({ projectId: 'req-1', stageId: 'requirements', outcome: 'done', bhsScore: 80, artifactId: 'a2' }),
      makeEntry({ projectId: 'req-1', stageId: 'testing', outcome: 'failed', bhsScore: 50, failureCode: 'EXEC_FAILED', artifactId: 'a3' }),
      makeEntry({ projectId: 'req-2', stageId: 'testing', outcome: 'blocked', failureCode: 'GATE_BLOCKED', artifactId: 'b1' }),
    ]);

    const evalReq1 = await archive.evaluateRequirement('req-1');
    expect(evalReq1.requirementId).toBe('req-1');
    expect(evalReq1.byStage.requirements).toEqual({ done: 2, blocked: 0, failed: 0, avgBhs: 85 });
    expect(evalReq1.byStage.testing).toEqual({ done: 0, blocked: 0, failed: 1, avgBhs: 50 });
    expect(evalReq1.avgBhs).toBe(73.3); // (90+80+50)/3 = 73.33 → roundTo1
    expect(evalReq1.failureRate).toBe(0.333); // 1/3 → roundTo3
    expect(evalReq1.priority).toBe('high'); // failed>0
    expect(evalReq1.suggestions).toContain('阶段 testing 失败率高，建议检查门禁/执行体');
    expect(evalReq1.suggestions).toContain('阶段 testing BHS 偏低，建议复核 prompt/规则');

    // 需求间隔离：req-2 的 blocked 不进 req-1 聚合
    const evalReq2 = await archive.evaluateRequirement('req-2');
    expect(evalReq2.byStage.testing).toEqual({ done: 0, blocked: 1, failed: 0 });
    expect(evalReq2.avgBhs).toBeUndefined();
    expect(evalReq2.failureRate).toBe(0);
    expect(evalReq2.priority).toBe('medium'); // blocked 占比 1/1 > 0.5
    expect(evalReq2.suggestions).toContain('阶段 testing 门禁拦截频繁，建议复核 L2 规则误杀');
  });

  it('无记录的需求 → 空评估（byStage 空、failureRate 0、priority low）', async () => {
    const archive = new InMemoryQualityArchive();
    const evalUnknown = await archive.evaluateRequirement('req-nope');
    expect(evalUnknown.byStage).toEqual({});
    expect(evalUnknown.failureRate).toBe(0);
    expect(evalUnknown.priority).toBe('low');
    expect(evalUnknown.suggestions).toEqual([]);
    expect(evalUnknown.avgBhs).toBeUndefined();
  });

  it('无 bhsScore 记录 → avgBhs 省略，priority 只看 failed/blocked', async () => {
    const archive = new InMemoryQualityArchive();
    await record(archive, [
      makeEntry({ projectId: 'req-x', outcome: 'done', artifactId: 'a1' }),
      makeEntry({ projectId: 'req-x', outcome: 'done', artifactId: 'a2' }),
    ]);
    const e = await archive.evaluateRequirement('req-x');
    expect(e.avgBhs).toBeUndefined();
    expect(e.priority).toBe('low');
  });

  it('空 requirementId 抛错', async () => {
    const archive = new InMemoryQualityArchive();
    await expect(archive.evaluateRequirement('   ')).rejects.toThrow('requirementId 不能为空');
  });
});

describe('listEvaluations / listHighPriority（高优先级即时提示）', () => {
  it('listEvaluations：覆盖所有有记录需求，requirementId 升序', async () => {
    const archive = new InMemoryQualityArchive();
    await record(archive, [
      makeEntry({ projectId: 'req-b', outcome: 'done', bhsScore: 100, artifactId: 'a1' }),
      makeEntry({ projectId: 'req-a', outcome: 'failed', bhsScore: 40, artifactId: 'a2' }),
    ]);
    const all = await archive.listEvaluations();
    expect(all.map((e) => e.requirementId)).toEqual(['req-a', 'req-b']);
  });

  it('listHighPriority：只返回 priority=high 的评估', async () => {
    const archive = new InMemoryQualityArchive();
    await record(archive, [
      // req-high：failed → high
      makeEntry({ projectId: 'req-high', outcome: 'failed', bhsScore: 50, artifactId: 'h1' }),
      // req-bhs：无 failed 但 avgBhs<60 → high
      makeEntry({ projectId: 'req-bhs', outcome: 'done', bhsScore: 55, artifactId: 'h2' }),
      // req-med：blocked 多 → medium
      makeEntry({ projectId: 'req-med', outcome: 'blocked', failureCode: 'GATE_BLOCKED', artifactId: 'm1' }),
      makeEntry({ projectId: 'req-med', outcome: 'blocked', failureCode: 'GATE_BLOCKED', artifactId: 'm2' }),
      makeEntry({ projectId: 'req-med', outcome: 'done', bhsScore: 80, artifactId: 'm3' }),
      // req-low：全 done → low
      makeEntry({ projectId: 'req-low', outcome: 'done', bhsScore: 90, artifactId: 'l1' }),
    ]);
    const high = await archive.listHighPriority();
    expect(high.map((e) => e.requirementId).sort()).toEqual(['req-bhs', 'req-high']);
    expect(high.every((e) => e.priority === 'high')).toBe(true);
  });

  it('buildRequirementEvaluation 纯函数与类方法结果一致', () => {
    const entries = [
      makeEntry({ projectId: 'req-1', outcome: 'done', bhsScore: 100, artifactId: 'a1' }),
    ];
    const pure = buildRequirementEvaluation('req-1', entries);
    expect(pure.priority).toBe('low');
    expect(pure.failureRate).toBe(0);
  });
});

describe('submitOptimization（人 review 闭环：经验入库 / 已驳回）', () => {
  function makeWriter(): { writer: LearningKnowledgeWriter; calls: unknown[] } {
    const calls: unknown[] = [];
    const writer: LearningKnowledgeWriter = {
      writeBack: vi.fn(async (w: unknown) => {
        calls.push(w);
        return { id: 'kb-entry-1' };
      }),
    };
    return { writer, calls };
  }

  it('approve：把评估建议写入知识库（经验入库），返回 applied=true', async () => {
    const archive = new InMemoryQualityArchive();
    await record(archive, [
      makeEntry({ projectId: 'req-1', stageId: 'testing', outcome: 'failed', bhsScore: 40, artifactId: 'a1' }),
    ]);
    const { writer, calls } = makeWriter();

    const record1 = await archive.submitOptimization('req-1', 'approve', writer);

    expect(record1.requirementId).toBe('req-1');
    expect(record1.decision).toBe('approve');
    expect(record1.applied).toBe(true);
    expect(record1.writtenCount).toBe(1);
    expect(record1.at).toBeTruthy();
    expect(calls).toHaveLength(1);
    const payload = calls[0] as {
      title: string;
      content: string;
      space: string;
      sourceRef: string;
      type: string;
      tags: string[];
      confidence: number;
    };
    expect(payload.title).toBe('需求 req-1 质量优化建议（经验）');
    expect(payload.content).toContain('阶段 testing 失败率高');
    expect(payload.space).toBe('dlc-learning');
    expect(payload.sourceRef).toBe('requirement:req-1');
    expect(payload.type).toBe('experience');
    expect(payload.tags).toContain('learning-loop');
    expect(payload.confidence).toBe(0.8);
  });

  it('approve 且无建议 → 不入库，applied=false + note', async () => {
    const archive = new InMemoryQualityArchive();
    await record(archive, [
      makeEntry({ projectId: 'req-clean', outcome: 'done', bhsScore: 100, artifactId: 'a1' }),
    ]);
    const { writer, calls } = makeWriter();

    const record1 = await archive.submitOptimization('req-clean', 'approve', writer);

    expect(record1.applied).toBe(false);
    expect(record1.writtenCount).toBe(0);
    expect(record1.note).toContain('无优化建议');
    expect(calls).toHaveLength(0);
  });

  it('approve 未注入写入器 → 不入库，applied=false + note', async () => {
    const archive = new InMemoryQualityArchive();
    await record(archive, [
      makeEntry({ projectId: 'req-1', outcome: 'failed', artifactId: 'a1' }),
    ]);
    const record1 = await archive.submitOptimization('req-1', 'approve');
    expect(record1.applied).toBe(false);
    expect(record1.note).toContain('未注入知识库写入器');
  });

  it('approve 且写入器抛错 → 旁路不抛，applied=false + note（可回溯）', async () => {
    const archive = new InMemoryQualityArchive();
    await record(archive, [
      makeEntry({ projectId: 'req-1', outcome: 'failed', artifactId: 'a1' }),
    ]);
    const writer: LearningKnowledgeWriter = {
      writeBack: vi.fn(async () => {
        throw new Error('kb down');
      }),
    };
    const record1 = await archive.submitOptimization('req-1', 'approve', writer);
    expect(record1.applied).toBe(false);
    expect(record1.note).toContain('经验入库失败: kb down');
  });

  it('reject：记录「已驳回」，不调用写入器', async () => {
    const archive = new InMemoryQualityArchive();
    await record(archive, [
      makeEntry({ projectId: 'req-1', outcome: 'failed', artifactId: 'a1' }),
    ]);
    const { writer, calls } = makeWriter();

    const record1 = await archive.submitOptimization('req-1', 'reject', writer);

    expect(record1.decision).toBe('reject');
    expect(record1.applied).toBe(false);
    expect(record1.writtenCount).toBe(0);
    expect(record1.note).toContain('已驳回');
    expect(calls).toHaveLength(0);
  });

  it('决策日志 append-only：approve + reject 都可回溯', async () => {
    const archive = new InMemoryQualityArchive();
    await record(archive, [
      makeEntry({ projectId: 'req-1', outcome: 'failed', artifactId: 'a1' }),
    ]);
    const { writer } = makeWriter();
    await archive.submitOptimization('req-1', 'approve', writer);
    await archive.submitOptimization('req-1', 'reject', writer);

    const log = await archive.listOptimizationDecisions();
    expect(log).toHaveLength(2);
    expect(log[0]?.decision).toBe('approve');
    expect(log[1]?.decision).toBe('reject');
  });

  it('非法 decision / 空 requirementId 抛错', async () => {
    const archive = new InMemoryQualityArchive();
    await expect(archive.submitOptimization('req-1', 'approve')).resolves.toBeTruthy();
    await expect(
      archive.submitOptimization('req-1', 'maybe' as never),
    ).rejects.toThrow('decision 必须是 approve / reject');
    await expect(archive.submitOptimization('   ', 'reject')).rejects.toThrow(
      'requirementId 不能为空',
    );
  });
});

describe('summarizeSince（契约回归：按时间窗聚合仍工作）', () => {
  it('按时间窗口聚合 done/blocked/failed + avgBhs + suggestions', async () => {
    const archive = new InMemoryQualityArchive();
    await record(archive, [
      makeEntry({ stageId: 'requirements', outcome: 'done', bhsScore: 90, timestamp: '2026-01-02T00:00:00.000Z', artifactId: 'a1' }),
      makeEntry({ stageId: 'requirements', outcome: 'failed', bhsScore: 50, timestamp: '2026-01-02T00:00:00.000Z', artifactId: 'a2' }),
      makeEntry({ stageId: 'requirements', outcome: 'done', bhsScore: 100, timestamp: '2025-01-01T00:00:00.000Z', artifactId: 'a3' }), // 窗口外
    ]);

    const summary = await archive.summarizeSince('2026-01-01T00:00:00.000Z');
    expect(summary.totalSamples).toBe(2);
    expect(summary.byStage.requirements).toEqual({ done: 1, blocked: 0, failed: 1, avgBhs: 70 });
    expect(summary.avgBhs).toBe(70);
    expect(summary.suggestions).toContain('阶段 requirements 失败率高，建议检查门禁/执行体');
  });
});

// 类型级断言：RequirementEvaluation / OptimizationDecisionRecord 形状可被路由/调用方消费
const _evalShape: RequirementEvaluation = {
  requirementId: 'r',
  byStage: {},
  failureRate: 0,
  priority: 'low',
  suggestions: [],
};
const _recordShape: OptimizationDecisionRecord = {
  requirementId: 'r',
  decision: 'reject',
  at: '2026-01-01T00:00:00.000Z',
  applied: false,
  writtenCount: 0,
};
void _evalShape;
void _recordShape;
