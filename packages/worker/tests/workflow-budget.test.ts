/**
 * ADR-015 P1：token 预算熔断（TestWorkflowEnvironment 集成测试）。
 *
 * 断言的是结算语义，不是「省了多少钱」：
 *  1. 阶段级结算：每跑完一阶段累加 metrics.tokens，超限即整条按 budget 收口；
 *  2. 收口口径：未开始 → PIPELINE_ABORTED(retryable:false)；在飞/待裁决 → BUDGET_EXCEEDED + canceledBy=budget；
 *  3. 未设上限 = 永不熔断（向后兼容）；
 *  4. 预算在 needs-review 之前生效——耗尽时不该再挂起等人决定。
 *
 * 运行中打断（单阶段就烧穿预算）刻意不承诺：那需要侧车进度流（P2）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { Client } from '@temporalio/client';
import { executeStageActivity, setActivityDeps } from '../src/activities.js';
import { startPipeline } from '../src/client.js';
import { getPipelineQuery, sdlcPipelineWorkflow } from '../src/workflows.js';
import {
  makeMockDeps,
  needsReviewResult,
  successResult,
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
  mocks.tool.resultsQueue = {};
  mocks.tool.delayMs = 0;
  mocks.gate.calls = [];
  mocks.gate.reports = {};
  mocks.hitl.requests = [];
  mocks.observability.events = [];
});

const done = (stageId: string, tokens: number) => successResult({ metrics: { tokens, durationMs: 10, retries: 0 } });

describe('ADR-015 P1 预算熔断', () => {
  it(
    '首阶段超限：后续阶段不执行，整条按 budget 收口',
    async () => {
      const projectId = 'proj-budget-hit';
      const template = twoStageTemplate();
      mocks.tool.results = { prepare: done('prepare', 120) };

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
        tokenBudget: 50,
      });
      const pipeline = await waitForPipeline(handle, (p) => p.aborted !== undefined);

      expect(pipeline.aborted?.by).toBe('budget');
      expect(pipeline.aborted?.reason).toContain('预算');
      // 已跑完的阶段保留真实结果
      expect(pipeline.stages.prepare?.status).toBe('done');
      // 未开始 → PIPELINE_ABORTED 且不可重试
      expect(pipeline.stages.build?.status).toBe('failed');
      expect(pipeline.stages.build?.failure).toMatchObject({
        code: 'PIPELINE_ABORTED',
        retryable: false,
      });
      // 后续阶段确实没被执行
      expect(mocks.tool.calls.map((c) => c.stageId)).toEqual(['prepare']);
    },
    TEST_TIMEOUT,
  );

  it(
    '预算未超（边界内）：两阶段都跑完，不产生 aborted',
    async () => {
      const projectId = 'proj-budget-ok';
      const template = twoStageTemplate();
      mocks.tool.results = { prepare: done('prepare', 30), build: done('build', 20) };

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
        tokenBudget: 100,
      });
      const pipeline = await waitForPipeline(handle, (p) =>
        Object.values(p.stages).every((s) => s.status === 'done' || s.status === 'failed'),
      );

      expect(pipeline.aborted).toBeUndefined();
      expect(pipeline.stages.prepare?.status).toBe('done');
      expect(pipeline.stages.build?.status).toBe('done');
    },
    TEST_TIMEOUT,
  );

  it(
    '不设上限：永不熔断（向后兼容）',
    async () => {
      const projectId = 'proj-budget-none';
      const template = twoStageTemplate();
      mocks.tool.results = { prepare: done('prepare', 10_000), build: done('build', 10_000) };

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
      });
      const pipeline = await handle.result();

      expect(pipeline.aborted).toBeUndefined();
      expect(pipeline.stages.prepare?.status).toBe('done');
      expect(pipeline.stages.build?.status).toBe('done');
    },
    TEST_TIMEOUT,
  );

  it(
    '人工把关阶段超限：先熔断，不挂起等裁决；该阶段按 BUDGET_EXCEEDED 收口',
    async () => {
      const projectId = 'proj-budget-review';
      const template = twoStageTemplate({ prepareHumanGate: true });
      mocks.tool.results = { prepare: { ...needsReviewResult(), ...done('prepare', 120) } };

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
        tokenBudget: 50,
      });
      const pipeline = await waitForPipeline(handle, (p) => p.aborted !== undefined);

      expect(pipeline.aborted?.by).toBe('budget');
      // needs-review 属于「已开始」：走取消口径（真实产出存在但被预算终止）
      expect(pipeline.stages.prepare?.status).toBe('failed');
      expect(pipeline.stages.prepare?.failure).toMatchObject({
        code: 'BUDGET_EXCEEDED',
        canceledBy: 'budget',
      });
      expect(pipeline.stages.build?.failure).toMatchObject({ code: 'PIPELINE_ABORTED' });
    },
    TEST_TIMEOUT,
  );
});