/**
 * FlowEngineImpl 单测：start（防双跑）/ retryStage / submitDecision / applyPause + 依赖注入。
 * 全部用内存 mock（tests/mocks.ts），不 import 其他 orc-* 包、不起真实服务。
 */
import { describe, expect, it } from 'vitest';
import type { FlowTemplate, HumanGateDecision } from '@dlc/contracts';
import {
  createHarness,
  failedResult,
  needsReviewResult,
  successResult,
  waitFor,
  type Harness,
} from './mocks.js';
import {
  StateGuardError,
  TemplateCycleError,
  TemplateValidationError,
  WorkflowNotFoundError,
} from '../src/errors.js';

const PROJECT = 'pkg-001';

function decision(
  d: HumanGateDecision['decision'],
  opts: { reviewer?: string; comment?: string; requestId?: string; stageId?: string } = {},
): { requestId: string; projectId: string; stageId: string; decision: HumanGateDecision } {
  return {
    requestId: opts.requestId ?? `req-${d}-${Math.random().toString(36).slice(2)}`,
    projectId: PROJECT,
    stageId: opts.stageId ?? 'develop', // 缺省 develop（历史调用不变），test-case 场景显式传 stageId
    decision: {
      decision: d,
      reviewer: opts.reviewer ?? 'u1',
      comment: opts.comment,
      timestamp: '2026-01-01T00:00:00.000Z',
    },
  };
}

describe('start（实例化 + 防双跑）', () => {
  it('默认模板全 SUCCESS：整个 DAG 跑到 done，workflowId = {namespace}:{projectId}', async () => {
    const h = createHarness();
    const result = await h.engine.start({ projectId: PROJECT });
    expect(result).toEqual({ workflowId: 'dlc:pkg-001', alreadyRunning: false });

    // ADR-002（commit 021ad62）：默认模板 test-case 配阻断式 human-gate
    // （config.humanGate = { enabled, blocking, nodes:['test-case-review'] }）——
    // SUCCESS 也先落 needs-review。先人工 approve 收口 test-case，整个 DAG 才推进 done。
    await h.engine.submitDecision(
      decision('approve', { requestId: 'ap-full-dag', stageId: 'test-case' }),
    );

    const pipeline = h.engine.getPipeline(PROJECT);
    expect(pipeline.projectId).toBe(PROJECT);
    expect(pipeline.templateRef).toEqual({ id: 'dlc/default-flow', version: 'v1.0.0' });
    for (const [stageId, state] of Object.entries(pipeline.stages)) {
      expect(state.status, `${stageId} 应 done`).toBe('done');
    }
    // 依赖注入被真实调用
    expect(h.tool.calls.length).toBeGreaterThan(0);
    expect(h.gate.runs.length).toBeGreaterThan(0);
  });

  it('二次 start → alreadyRunning=true（REJECT_DUPLICATE 防双跑），不重复执行', async () => {
    const h = createHarness();
    await h.engine.start({ projectId: PROJECT });
    const callsBefore = h.tool.calls.length;

    const second = await h.engine.start({ projectId: PROJECT });
    expect(second.alreadyRunning).toBe(true);
    expect(second.workflowId).toBe('dlc:pkg-001');
    expect(h.tool.calls.length).toBe(callsBefore);
    expect(h.engine.isRunning(PROJECT)).toBe(true);
    expect(h.engine.listRunningWorkflows()).toEqual(['dlc:pkg-001']);
  });

  it('namespace 可注入：workflowId = ns:projectId', async () => {
    const h = createHarness({ namespace: 'acme' });
    const result = await h.engine.start({ projectId: PROJECT });
    expect(result.workflowId).toBe('acme:pkg-001');
  });

  it('模板有环 → TemplateCycleError', async () => {
    const cyclic: FlowTemplate = {
      id: 'dlc/cyclic',
      version: 'v1.0.0',
      name: 'cyclic',
      scope: 'team',
      status: 'active',
      nodes: [
        { stageId: 'a', libraryRef: 'requirement', dependsOn: [{ nodeId: 'b', waitFor: 'all' }], optional: false, mode: 'ai' },
        { stageId: 'b', libraryRef: 'architecture', dependsOn: [{ nodeId: 'a', waitFor: 'all' }], optional: false, mode: 'ai' },
      ],
    };
    const h = createHarness({ resolveTemplate: async () => cyclic });
    h.config.templates.set('dlc/cyclic@v1.0.0', cyclic); // 注册到配置 mock（mergeAndLock 读取）
    await expect(h.engine.start({ projectId: PROJECT })).rejects.toThrow(TemplateCycleError);
  });

  it('配置校验失败 → TemplateValidationError（模板不允许实例化）', async () => {
    const h = createHarness();
    h.config.validationResults.set('dlc/default-flow@v1.0.0', {
      valid: false,
      errors: ['必做阶段缺失'],
    });
    await expect(h.engine.start({ projectId: PROJECT })).rejects.toThrow(TemplateValidationError);
  });

  it('mode:skip 可选阶段：初始即 skipped，下游 optional 依赖仍满足（已裁决）', async () => {
    const skipTemplate: FlowTemplate = {
      id: 'dlc/skip-flow',
      version: 'v1.0.0',
      name: 'skip',
      scope: 'global',
      status: 'active',
      nodes: [
        { stageId: 'prepare', libraryRef: 'prepare', dependsOn: [], optional: false, mode: 'manual' },
        { stageId: 'requirement', libraryRef: 'requirement', dependsOn: [{ nodeId: 'prepare', waitFor: 'all' }], optional: false, mode: 'manual' },
        {
          stageId: 'test-strategy',
          libraryRef: 'test-strategy',
          dependsOn: [{ nodeId: 'requirement', waitFor: 'any' }],
          optional: true,
          mode: 'skip',
        },
        {
          stageId: 'test-case',
          libraryRef: 'test-case',
          dependsOn: [
            { nodeId: 'requirement', waitFor: 'all' },
            { nodeId: 'test-strategy', waitFor: 'any', optional: true },
          ],
          optional: false,
          mode: 'ai',
        },
      ],
    };
    const h = createHarness({ resolveTemplate: async () => skipTemplate });
    h.config.templates.set('dlc/skip-flow@v1.0.0', skipTemplate);
    await h.engine.start({ projectId: PROJECT });
    const stages = h.engine.getPipeline(PROJECT).stages;
    expect(stages['test-strategy']?.status).toBe('skipped');
    expect(stages['test-case']?.status).toBe('done');
  });
});

describe('retryStage（重跑信号 I-07）', () => {
  it('门禁打回 blocked → retry-stage 重执行 → done，attempts+1，下游继续', async () => {
    const h = createHarness();
    h.gate.decisions.set(`${PROJECT}:develop`, 'block');
    await h.engine.start({ projectId: PROJECT });

    const devBlocked = h.engine.getPipeline(PROJECT).stages.develop;
    expect(devBlocked?.status).toBe('blocked');
    expect(devBlocked?.failure?.code).toBe('GATE_BLOCKED');
    expect(h.engine.getPipeline(PROJECT).stages.test?.status).toBe('pending'); // 下游被阻断

    h.gate.decisions.delete(`${PROJECT}:develop`);
    const devCallsBefore = h.tool.calls.filter((c) => c.ctx.stageId === 'develop').length;
    await h.engine.retryStage({
      requestId: 'retry-1',
      projectId: PROJECT,
      stageId: 'develop',
      reason: '门禁已解除，重跑',
    });

    const devAfter = h.engine.getPipeline(PROJECT).stages.develop;
    expect(devAfter?.status).toBe('done');
    expect(devAfter?.failure?.attempts).toBe(2); // block 记 1 → retry 递增
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'develop').length).toBe(devCallsBefore + 1);
    // ADR-002（commit 021ad62）：默认模板 test-case 配阻断式 human-gate —— develop 门禁解除重跑
    // done 后，test 还需等 test-case 的 needs-review 人工 approve 收口才能跑；补这一步收口再断言下游。
    await h.engine.submitDecision(
      decision('approve', { requestId: 'ap-retry-tc', stageId: 'test-case' }),
    );
    expect(h.engine.getPipeline(PROJECT).stages.test?.status).toBe('done');
  });

  it('执行失败 failed → retry-stage 重执行成功 → done', async () => {
    const h = createHarness();
    h.tool.queues.set('requirement', [failedResult('requirement'), successResult('requirement')]);
    await h.engine.start({ projectId: PROJECT });
    expect(h.engine.getPipeline(PROJECT).stages.requirement?.status).toBe('failed');
    expect(h.engine.getPipeline(PROJECT).stages.architecture?.status).toBe('pending');

    await h.engine.retryStage({ requestId: 'retry-2', projectId: PROJECT, stageId: 'requirement' });
    const req = h.engine.getPipeline(PROJECT).stages.requirement;
    expect(req?.status).toBe('done');
    expect(req?.failure?.attempts).toBe(2);
    expect(h.engine.getPipeline(PROJECT).stages.architecture?.status).toBe('done');
  });

  it('非 failed/blocked 阶段（pending/needs-review）拒绝重跑', async () => {
    const h = createHarness();
    h.tool.queues.set('requirement', [failedResult('requirement')]);
    await h.engine.start({ projectId: PROJECT });
    // architecture 因上游 requirement failed 而 pending
    await expect(
      h.engine.retryStage({ requestId: 'r', projectId: PROJECT, stageId: 'architecture' }),
    ).rejects.toThrow(StateGuardError);

    // develop needs-review 后不允许 retry-stage（应走 submitDecision request-changes）
    const h2 = createHarness();
    h2.tool.queues.set('develop', [needsReviewResult('develop')]);
    await h2.engine.start({ projectId: 'pkg-002' });
    await expect(
      h2.engine.retryStage({ requestId: 'r', projectId: 'pkg-002', stageId: 'develop' }),
    ).rejects.toThrow(StateGuardError);
  });

  it('requestId 幂等：同一 requestId 重复 retry 不重复执行（AT-5）', async () => {
    const h = createHarness();
    h.gate.decisions.set(`${PROJECT}:develop`, 'block');
    await h.engine.start({ projectId: PROJECT });

    h.gate.decisions.delete(`${PROJECT}:develop`);
    const signal = { requestId: 'retry-idem', projectId: PROJECT, stageId: 'develop' };
    await h.engine.retryStage(signal);
    const callsAfterFirst = h.tool.calls.filter((c) => c.ctx.stageId === 'develop').length;
    await h.engine.retryStage(signal); // 同 requestId → no-op
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'develop').length).toBe(callsAfterFirst);
    expect(h.engine.getPipeline(PROJECT).stages.develop?.status).toBe('done');
  });
});

describe('submitDecision（人工决策 I-06）', () => {
  it('approve：needs-review → done（prevStatus 恢复），下游继续流转', async () => {
    const h = createHarness();
    h.tool.queues.set('develop', [needsReviewResult('develop'), successResult('develop')]);
    await h.engine.start({ projectId: PROJECT });

    const dev = h.engine.getPipeline(PROJECT).stages.develop;
    expect(dev?.status).toBe('needs-review');
    expect(dev?.prevStatus).toBe('in-progress'); // 进入 needs-review 前记录

    // ADR-002（commit 021ad62）：默认模板 test-case 配阻断式 human-gate，本流程同时存在
    // 两处 needs-review —— develop（工具 NEEDS_REVIEW，无 humanGate 配置，非阻断）与
    // test-case（阻断式 human-gate）。按 stageId 精确区分，不把两者混为一个。
    const developRequest = h.hitl.requests.find((r) => r.stageId === 'develop');
    const testCaseRequest = h.hitl.requests.find((r) => r.stageId === 'test-case');
    expect(developRequest).toBeDefined();
    expect(developRequest?.blocking).toBe(false);
    expect(testCaseRequest).toBeDefined();
    expect(testCaseRequest?.blocking).toBe(true);

    // 第一拍：approve develop → needs-review 收口 done（prevStatus 恢复语义由 done 落态体现）。
    await h.engine.submitDecision(decision('approve', { requestId: 'ap-1' }));
    expect(h.engine.getPipeline(PROJECT).stages.develop?.status).toBe('done');
    // develop approve 已把 code-review 推进 done，但 test 仍等在 test-case 的阻断式
    // human-gate 上（needs-review），test/document 未到 —— 下游推进被 test-case 拦下。
    expect(h.engine.getPipeline(PROJECT).stages['code-review']?.status).toBe('done');
    expect(h.engine.getPipeline(PROJECT).stages['test-case']?.status).toBe('needs-review');
    expect(h.engine.getPipeline(PROJECT).stages.test?.status).toBe('pending');
    expect(h.engine.getPipeline(PROJECT).stages.document?.status).toBe('pending');

    // 第二拍：approve test-case → 收口 done，test/document 继续流转到 done。
    await h.engine.submitDecision(decision('approve', { requestId: 'ap-2', stageId: 'test-case' }));
    expect(h.engine.getPipeline(PROJECT).stages['test-case']?.status).toBe('done');
    expect(h.engine.getPipeline(PROJECT).stages.test?.status).toBe('done'); // 下游推进
    expect(h.engine.getPipeline(PROJECT).stages.document?.status).toBe('done');
  });

  it('request-changes：打回循环 → in-progress 重执行（attempts+1、版本递增）→ 成功后 done', async () => {
    const h = createHarness();
    h.tool.queues.set('develop', [needsReviewResult('develop'), successResult('develop')]);
    await h.engine.start({ projectId: PROJECT });

    await h.engine.submitDecision(
      decision('request-changes', { requestId: 'rc-1', comment: '用例粒度不足' }),
    );
    const dev = h.engine.getPipeline(PROJECT).stages.develop;
    expect(dev?.status).toBe('done');
    expect(dev?.failure?.code).toBe('REQUEST_CHANGES');
    expect(dev?.failure?.attempts).toBe(1);
    expect(dev?.failure?.reason).toBe('用例粒度不足');
    // 版本递增：v1（首轮）→ 状态机打回 bump v2 → 重执行单调不减 v3
    expect(dev?.artifacts[0]?.version).toBe('v3');
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'develop').length).toBe(2);
  });

  it('reject：同 request-changes（默认 code REJECTED）', async () => {
    const h = createHarness();
    h.tool.queues.set('develop', [needsReviewResult('develop'), successResult('develop')]);
    await h.engine.start({ projectId: PROJECT });

    await h.engine.submitDecision(decision('reject', { requestId: 'rj-1', comment: '不符合验收标准' }));
    const dev = h.engine.getPipeline(PROJECT).stages.develop;
    expect(dev?.status).toBe('done');
    expect(dev?.failure?.code).toBe('REJECTED');
    expect(dev?.failure?.attempts).toBe(1);
  });

  it('humanGate 配置开启（阻断式）：SUCCESS 也进 needs-review，request-changes 重执行后再次 needs-review（打回循环）', async () => {
    const reviewTemplate: FlowTemplate = {
      id: 'dlc/review-flow',
      version: 'v1.0.0',
      name: 'review',
      scope: 'global',
      status: 'active',
      nodes: [
        { stageId: 'requirement', libraryRef: 'requirement', dependsOn: [], optional: false, mode: 'manual' },
        {
          stageId: 'develop',
          libraryRef: 'develop',
          dependsOn: [{ nodeId: 'requirement', waitFor: 'all' }],
          optional: false,
          mode: 'ai',
          config: { humanGate: { enabled: true, reviewerRoles: ['reviewer'], blocking: true } },
        },
      ],
    };
    const h = createHarness({ resolveTemplate: async () => reviewTemplate });
    h.config.templates.set('dlc/review-flow@v1.0.0', reviewTemplate);
    await h.engine.start({ projectId: PROJECT });
    expect(h.engine.getPipeline(PROJECT).stages.develop?.status).toBe('needs-review');
    expect(h.hitl.requests[0]?.blocking).toBe(true);
    expect(h.hitl.requests[0]?.reviewerRoles).toEqual(['reviewer']);

    await h.engine.submitDecision(decision('request-changes', { requestId: 'rc-2', comment: '改' }));
    const dev = h.engine.getPipeline(PROJECT).stages.develop;
    expect(dev?.status).toBe('needs-review'); // 再次进入人工节点
    expect(dev?.failure?.attempts).toBe(1);
    expect(h.hitl.requests.length).toBe(2);
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'develop').length).toBe(2);
  });

  it('非 needs-review 阶段提交决策 → StateGuardError', async () => {
    const h = createHarness();
    await h.engine.start({ projectId: PROJECT }); // 全部 done
    await expect(h.engine.submitDecision(decision('approve'))).rejects.toThrow(StateGuardError);
  });

  it('requestId 幂等：同一 requestId 重复 approve 不重复处理（AT-5）', async () => {
    const h = createHarness();
    h.tool.queues.set('develop', [needsReviewResult('develop'), successResult('develop')]);
    await h.engine.start({ projectId: PROJECT });

    const input = decision('approve', { requestId: 'ap-idem' });
    await h.engine.submitDecision(input);
    const devCalls = h.tool.calls.filter((c) => c.ctx.stageId === 'develop').length;
    await h.engine.submitDecision(input); // 同 requestId → no-op（状态已 done 也不抛）
    expect(h.tool.calls.filter((c) => c.ctx.stageId === 'develop').length).toBe(devCalls);
    expect(h.engine.getPipeline(PROJECT).stages.develop?.status).toBe('done');
  });
});

describe('applyPause（观测反向控制 I-09）', () => {
  it('pause/resume 经状态守卫：in-progress 可暂停；done 拒绝；resume 非暂停拒绝', async () => {
    const h = createHarness();
    h.tool.park('develop');
    const startPromise = h.engine.start({ projectId: PROJECT }); // develop 挂起，不 await
    await waitFor(() => h.tool.calls.some((c) => c.ctx.stageId === 'develop'), 2000, 'dev 开始执行');

    // 挂起中的 develop 处于 in-progress，可 pause（重复 pause 幂等）
    await h.engine.applyPause({ projectId: PROJECT, stageId: 'develop', action: 'pause' });
    await h.engine.applyPause({ projectId: PROJECT, stageId: 'develop', action: 'pause', reason: '成本熔断' });
    await h.engine.applyPause({ projectId: PROJECT, stageId: 'develop', action: 'resume' });
    // 再次 resume（未暂停）→ StateGuardError
    await expect(
      h.engine.applyPause({ projectId: PROJECT, stageId: 'develop', action: 'resume' }),
    ).rejects.toThrow(StateGuardError);

    // 已完成阶段不可暂停
    await expect(
      h.engine.applyPause({ projectId: PROJECT, stageId: 'prepare', action: 'pause' }),
    ).rejects.toThrow(StateGuardError);

    h.tool.release('develop', successResult('develop'));
    await startPromise;
    expect(h.engine.getPipeline(PROJECT).stages.develop?.status).toBe('done');
  });

  it('暂停期间拒绝 retry-stage（需先 resume）', async () => {
    const h = createHarness();
    h.tool.park('develop');
    const startPromise = h.engine.start({ projectId: PROJECT });
    await waitFor(() => h.tool.calls.some((c) => c.ctx.stageId === 'develop'), 2000, 'dev 开始执行');

    await h.engine.applyPause({ projectId: PROJECT, stageId: 'develop', action: 'pause' });
    await expect(
      h.engine.retryStage({ requestId: 'r-paused', projectId: PROJECT, stageId: 'develop' }),
    ).rejects.toThrow(StateGuardError);

    await h.engine.applyPause({ projectId: PROJECT, stageId: 'develop', action: 'resume' });
    h.tool.release('develop', successResult('develop'));
    await startPromise;
  });
});

describe('观测与状态快照', () => {
  it('TraceEvent 已上报（stage-start/stage-end/human-gate/gate）', async () => {
    const h: Harness = createHarness();
    h.tool.queues.set('develop', [needsReviewResult('develop'), successResult('develop')]);
    await h.engine.start({ projectId: PROJECT });
    await h.engine.submitDecision(decision('approve', { requestId: 'ap-obs' }));

    const types = new Set(h.obs.events.map((e) => e.type));
    expect(types.has('stage-start')).toBe(true);
    expect(types.has('stage-end')).toBe(true);
    expect(types.has('human-gate')).toBe(true);
    expect(h.obs.events.some((e) => e.type === 'human-gate' && e.stageId === 'develop')).toBe(true);
  });

  it('未知 projectId：getPipeline / 命令均抛 WorkflowNotFoundError', async () => {
    const h = createHarness();
    expect(() => h.engine.getPipeline('ghost')).toThrow(WorkflowNotFoundError);
    await expect(
      h.engine.applyPause({ projectId: 'ghost', stageId: 'develop', action: 'pause' }),
    ).rejects.toThrow(WorkflowNotFoundError);
    await expect(
      h.engine.retryStage({ requestId: 'r', projectId: 'ghost', stageId: 'develop' }),
    ).rejects.toThrow(WorkflowNotFoundError);
  });
});
