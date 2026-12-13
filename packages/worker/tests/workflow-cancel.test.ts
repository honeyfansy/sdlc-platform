/**
 * ADR-015 P0：取消阶段 / 放弃整条（TestWorkflowEnvironment 集成测试）。
 *
 * 断言的是**编排层语义**，不是「activity 有没有被杀」：
 *  1. cancelStage 让在飞阶段落 failed + USER_CANCELED + canceledBy，下游保持 pending，
 *     workflow 不退出（人还能选重做还是放弃）；
 *  2. cancel 之后 retryStage 能重做，最终整条 done（取消 ≠ 不可恢复）；
 *  3. abortPipeline 让整条进终态：在飞 → USER_CANCELED，未开始 → PIPELINE_ABORTED，
 *     PipelineJson.aborted 留痕。
 *
 * 侧车侧「真的停掉远端执行体」由 packages/sidecar/tests/test_cancellation.py 覆盖。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { Client } from '@temporalio/client';
import { executeStageActivity, setActivityDeps } from '../src/activities.js';
import { startPipeline, toSnapshot } from '../src/client.js';
import {
  abortPipelineSignal,
  cancelStageSignal,
  isRunningQuery,
  retryStageSignal,
  sdlcPipelineWorkflow,
} from '../src/workflows.js';
import {
  makeMockDeps,
  templateInput,
  TASK_QUEUE,
  twoStageTemplate,
  waitForPipeline,
} from './helpers.js';

const HOOK_TIMEOUT = 300_000;
const TEST_TIMEOUT = 60_000;

let env: TestWorkflowEnvironment;
let worker: Worker;
let runPromise: Promise<void>;
let client: Client;
const mocks = makeMockDeps();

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
    client = new Client({ connection: env.connection });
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
  mocks.tool.delayMs = 0;
  mocks.gate.calls = [];
  mocks.gate.reports = {};
  mocks.hitl.requests = [];
  mocks.observability.events = [];
});

describe('ADR-015 P0 取消语义', () => {
  it(
    'cancelStage：在飞阶段落 USER_CANCELED，下游保持 pending，workflow 不退出',
    async () => {
      const projectId = 'proj-cancel';
      const template = twoStageTemplate();
      mocks.tool.delayMs = 800; // 让 activity 在飞，取消才有对象

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
      });

      await waitForPipeline(handle, (p) => p.stages.prepare?.status === 'in-progress');
      await handle.signal(cancelStageSignal, {
        projectId,
        stageId: 'prepare',
        by: 'user',
        reason: '跑偏了，止损',
      });

      const canceled = await waitForPipeline(
        handle,
        (p) => p.stages.prepare?.status === 'failed',
        20_000,
      );

      expect(canceled.stages.prepare?.failure?.code).toBe('USER_CANCELED');
      expect(canceled.stages.prepare?.failure?.canceledBy).toBe('user');
      expect(canceled.stages.prepare?.failure?.reason).toBe('跑偏了，止损');
      // 下游不流转：等人决定重做还是放弃
      expect(canceled.stages.build?.status).toBe('pending');
      expect(await handle.query(isRunningQuery)).toBe(true);

      // 取消必须写进 attempt 历史（否则看板看不出这一轮是被停掉的）
      expect(canceled.stages.prepare?.attempts?.at(-1)?.status).toBe('failed');
      expect(canceled.stages.prepare?.attempts?.at(-1)?.failure?.code).toBe('USER_CANCELED');
    },
    TEST_TIMEOUT,
  );

  it(
    'cancel 后 retryStage 能重做：取消不是不可恢复终态',
    async () => {
      const projectId = 'proj-cancel-retry';
      const template = twoStageTemplate();
      mocks.tool.delayMs = 600;

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
      });

      await waitForPipeline(handle, (p) => p.stages.prepare?.status === 'in-progress');
      await handle.signal(cancelStageSignal, { projectId, stageId: 'prepare' });
      await waitForPipeline(handle, (p) => p.stages.prepare?.status === 'failed', 20_000);

      mocks.tool.delayMs = 0;
      await handle.signal(retryStageSignal, {
        requestId: 'req-retry-1',
        projectId,
        stageId: 'prepare',
        reason: '换个方向重做',
      });

      const final = await handle.result();
      expect(final.stages.prepare?.status).toBe('done');
      expect(final.stages.build?.status).toBe('done');
      expect(final.aborted).toBeUndefined();
    },
    TEST_TIMEOUT,
  );

  it(
    'abortPipeline：整条进终态，在飞 USER_CANCELED、未开始 PIPELINE_ABORTED、aborted 留痕',
    async () => {
      const projectId = 'proj-abort';
      const template = twoStageTemplate();
      mocks.tool.delayMs = 800;

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
      });

      await waitForPipeline(handle, (p) => p.stages.prepare?.status === 'in-progress');
      await handle.signal(abortPipelineSignal, {
        projectId,
        by: 'user',
        reason: '需求取消，不做了',
      });

      const final = await handle.result();

      expect(final.aborted?.by).toBe('user');
      expect(final.aborted?.reason).toBe('需求取消，不做了');
      expect(final.stages.prepare?.status).toBe('failed');
      expect(final.stages.prepare?.failure?.code).toBe('USER_CANCELED');
      // 未开始的阶段用独立的码，避免统计时被当成「跑失败」
      expect(final.stages.build?.status).toBe('failed');
      expect(final.stages.build?.failure?.code).toBe('PIPELINE_ABORTED');
      expect(final.stages.build?.failure?.retryable).toBe(false);
    },
    TEST_TIMEOUT,
  );
});