/**
 * TemporalFlowEngine（FlowEngine 接口的 Temporal 实现）集成测试。
 *
 * 用 TestWorkflowEnvironment + 真实 Client 验证「FlowEngine 接口映射」全部走通：
 *  start（REJECT_DUPLICATE 防双跑）/ retryStage / submitDecision / transitionStage /
 *  applyPause / getPipeline / isRunning / getStageConfigs / listRunningWorkflows。
 *
 * mock 说明：真实 sdlcPipelineWorkflow + executeStageActivity + 内存 mock 的 5 个
 * contracts-internal 接口（不起真实边车/Temporal server）；resolveTemplate 返回固定模板。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { Client } from '@temporalio/client';
import { executeStageActivity, setActivityDeps } from '../src/activities.js';
import { createTemporalFlowEngine, type TemporalFlowEngine } from '../src/temporal-flow-engine.js';
import {
  makeMockDeps,
  manualGateTemplate,
  reworkTemplate,
  sleep,
  TASK_QUEUE,
  twoStageTemplate,
} from './helpers.js';
import type { FlowTemplate } from '@dlc/contracts';

const HOOK_TIMEOUT = 300_000; // 首次 TestWorkflowEnvironment.createLocal 需下载 temporal-server 二进制
const TEST_TIMEOUT = 60_000;

let env: TestWorkflowEnvironment;
let worker: Worker;
let runPromise: Promise<void>;
let engine: TemporalFlowEngine;
const mocks = makeMockDeps();

/** 引擎测试用模板解析：按 projectId 前缀返回对应模板（固定夹具）。 */
function resolveTemplate(projectId: string): FlowTemplate {
  if (projectId.startsWith('gate-')) return manualGateTemplate(); // manual 门控 → 稳定 pending（不自动跑）
  if (projectId.startsWith('rework-')) return reworkTemplate();
  if (projectId.startsWith('dec-')) return twoStageTemplate({ prepareHumanGate: true }); // needs-review 挂起
  return twoStageTemplate(); // 全自动链
}

async function waitFor(
  predicate: () => Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error('waitFor 超时');
    await sleep(50);
  }
}

beforeAll(
  async () => {
    env = await TestWorkflowEnvironment.createLocal();
    worker = await Worker.create({
      connection: env.nativeConnection,
      taskQueue: TASK_QUEUE,
      workflowsPath: fileURLToPath(new URL('../src/workflows.ts', import.meta.url)),
      activities: { executeStageActivity },
    });
    runPromise = worker.run();
    setActivityDeps(mocks.deps);
    const client = new Client({ connection: env.connection });
    engine = createTemporalFlowEngine({
      client,
      taskQueue: TASK_QUEUE,
      resolveTemplate,
      gateManualStages: true,
      autoRework: true,
    });
  },
  HOOK_TIMEOUT,
);

afterAll(async () => {
  await worker.shutdown();
  await runPromise;
  await env.teardown();
});

beforeEach(() => {
  mocks.tool.calls = [];
  mocks.tool.results = {};
  mocks.tool.resultsQueue = {};
  mocks.tool.delayMs = 0;
  mocks.gate.calls = [];
  mocks.gate.reports = {};
  mocks.hitl.requests = [];
  mocks.observability.events = [];
});

describe('TemporalFlowEngine（FlowEngine → Temporal 接口映射）', () => {
  it(
    'start → workflow 启动，getPipeline/isRunning/getStageConfigs 可读；二次 start → alreadyRunning=true（REJECT_DUPLICATE）',
    async () => {
      const projectId = 'gate-engine-start'; // manual 门控 → prepare 稳定 pending，workflow 存活
      const first = await engine.start({ projectId });
      expect(first.alreadyRunning).toBe(false);
      expect(first.workflowId).toBe(`default:${projectId}`);

      const pipeline = await engine.getPipeline(projectId);
      expect(pipeline.projectId).toBe(projectId);
      expect(pipeline.stages.prepare?.status).toBe('pending');
      expect(await engine.isRunning(projectId)).toBe(true);

      const stageConfigs = await engine.getStageConfigs(projectId);
      expect(stageConfigs.prepare).toBeDefined();

      // 二次 start → 防双跑（REJECT_DUPLICATE 语义）
      const second = await engine.start({ projectId });
      expect(second.alreadyRunning).toBe(true);
      expect(second.workflowId).toBe(first.workflowId);

      // 收尾：transition manual prepare → build 自动完成
      await engine.transitionStage({ requestId: 'r-close', projectId, stageId: 'prepare' });
      await waitFor(async () => (await engine.getPipeline(projectId)).stages.build?.status === 'done');
    },
    TEST_TIMEOUT,
  );

  it(
    'submitDecision(approve) 经 Signal 落 needs-review 阶段 → done',
    async () => {
      const projectId = 'dec-engine'; // dec- 前缀 → prepare humanGate 挂 needs-review
      await engine.start({ projectId });
      await waitFor(async () => (await engine.getPipeline(projectId)).stages.prepare?.status === 'needs-review');

      await engine.submitDecision({
        requestId: 'r-dec',
        projectId,
        stageId: 'prepare',
        decision: { decision: 'approve', reviewer: 'reviewer', timestamp: new Date().toISOString() },
      });
      await waitFor(async () => (await engine.getPipeline(projectId)).stages.build?.status === 'done');
      const final = await engine.getPipeline(projectId);
      expect(final.stages.prepare?.status).toBe('done');
      expect(final.stages.build?.status).toBe('done');
      expect(await engine.isRunning(projectId)).toBe(false);
    },
    TEST_TIMEOUT,
  );

  it(
    'transitionStage 经 Signal 流转 manual 阶段（门控调度 gateManualStages=true）',
    async () => {
      const projectId = 'gate-engine';
      await engine.start({ projectId });
      // manual prepare 停在 pending（不自动跑）
      await waitFor(async () => (await engine.getPipeline(projectId)).stages.prepare?.status === 'pending');
      expect(mocks.tool.calls.length).toBe(0);

      await engine.transitionStage({ requestId: 'r-trans', projectId, stageId: 'prepare' });
      await waitFor(async () => (await engine.getPipeline(projectId)).stages.build?.status === 'done');
      const final = await engine.getPipeline(projectId);
      expect(final.stages.prepare?.status).toBe('done');
      expect(final.stages.build?.status).toBe('done');
    },
    TEST_TIMEOUT,
  );

  it(
    'retryStage 经 Signal 重跑 failed 阶段 → done',
    async () => {
      const projectId = 'engine-retry';
      mocks.tool.results['prepare'] = {
        status: 'FAILED',
        artifacts: [],
        failure: { code: 'EXEC_FAILED', reason: 'mock 失败', retryable: true },
        metrics: { tokens: 0, durationMs: 0, retries: 0 },
      };
      await engine.start({ projectId });
      await waitFor(async () => (await engine.getPipeline(projectId)).stages.prepare?.status === 'failed');

      mocks.tool.results['prepare'] = {
        status: 'SUCCESS',
        artifacts: [],
        metrics: { tokens: 0, durationMs: 0, retries: 0 },
      };
      await engine.retryStage({ requestId: 'r-retry', projectId, stageId: 'prepare', reason: '修复后重试' });
      await waitFor(async () => (await engine.getPipeline(projectId)).stages.build?.status === 'done');
      const final = await engine.getPipeline(projectId);
      expect(final.stages.prepare?.status).toBe('done');
      expect(mocks.tool.calls.filter((c) => c.stageId === 'prepare').length).toBe(2);
    },
    TEST_TIMEOUT,
  );

  it(
    'applyPause 经 Signal 挂起/恢复 in-progress 阶段',
    async () => {
      const projectId = 'engine-pause';
      mocks.tool.delayMs = 500; // 给 pause 信号送达留窗口
      await engine.start({ projectId });

      await engine.applyPause({ projectId, stageId: 'build', action: 'pause', reason: '观察暂停' });
      // prepare 完成后 build 被暂停（不启动）
      await waitFor(async () => {
        const p = await engine.getPipeline(projectId);
        return p.stages.prepare?.status === 'done' && p.stages.build?.status === 'pending';
      });
      expect(mocks.tool.calls.filter((c) => c.stageId === 'build').length).toBe(0);

      await engine.applyPause({ projectId, stageId: 'build', action: 'resume' });
      await waitFor(async () => (await engine.getPipeline(projectId)).stages.build?.status === 'done');
      mocks.tool.delayMs = 0;
    },
    TEST_TIMEOUT,
  );

  it(
    '只读边界：未启动项目 isRunning=false、getPipeline 抛 WorkflowNotFoundError（name 识别，api 404 映射）',
    async () => {
      expect(await engine.isRunning('engine-nope')).toBe(false);
      await expect(engine.getPipeline('engine-nope')).rejects.toMatchObject({
        name: 'WorkflowNotFoundError',
      });
      await expect(engine.getStageConfigs('engine-nope')).rejects.toMatchObject({
        name: 'WorkflowNotFoundError',
      });
    },
    TEST_TIMEOUT,
  );

  it(
    'listRunningWorkflows 列出运行中 workflow（WorkflowType + ExecutionStatus=Running）',
    async () => {
      const projectId = 'gate-engine-list'; // manual 门控 → prepare 停在 pending，workflow 存活
      await engine.start({ projectId });
      await waitFor(async () => (await engine.getPipeline(projectId)).stages.prepare?.status === 'pending');
      const running = await engine.listRunningWorkflows();
      expect(running).toContain(`default:${projectId}`);
    },
    TEST_TIMEOUT,
  );
});
