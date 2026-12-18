/**
 * ADR-015 P2：运行中人工插话（steer，TestWorkflowEnvironment 集成测试）。
 *
 * 语义断言：
 * 1. 只对当前在飞阶段生效：取消在飞 activity，同一 attempt 内 epoch+1 重投；
 * 2. 重投的 StageContext 携带 steering 文本（steerMessages 累计），侧车据此注入提示词；
 * 3. 阶段状态机不变（最终按重投结果落态），且 steer 事件进 trace（lifecycle/steer）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { Client } from '@temporalio/client';
import { executeStageActivity, setActivityDeps } from '../src/activities.js';
import { startPipeline } from '../src/client.js';
import { steerStageSignal, sdlcPipelineWorkflow } from '../src/workflows.js';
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

describe('ADR-015 P2 运行中人工插话（steer）', () => {
  it(
    'steer：在飞阶段以 epoch+1 重投，StageContext 携带 steerMessages，事件进 trace',
    async () => {
      const projectId = 'proj-steer';
      const template = twoStageTemplate();
      mocks.tool.delayMs = 900;

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
      });

      await waitForPipeline(handle, (p) => p.stages.prepare?.status === 'in-progress');
      await handle.signal(steerStageSignal, {
        projectId,
        stageId: 'prepare',
        text: '改用方案 B，不要碰旧接口',
        by: 'alice',
      });
      // 重投这一代快速返回，避免测试等太久
      mocks.tool.delayMs = 0;

      const final = await handle.result();
      expect(final.stages.prepare?.status).toBe('done');
      expect(final.stages.build?.status).toBe('done');

      const prepareCalls = mocks.tool.calls.filter((c) => c.stageId === 'prepare');
      expect(prepareCalls.length).toBeGreaterThanOrEqual(2);
      const steered = prepareCalls.find((c) => (c.ctx.steerMessages?.length ?? 0) > 0);
      expect(steered?.ctx.steerMessages).toEqual([
        expect.objectContaining({ text: '改用方案 B，不要碰旧接口', by: 'alice' }),
      ]);
      expect(steered?.ctx.epoch).toBe(1);

      // 同一 attempt 内重投，不产生新 attempt
      expect(final.stages.prepare?.attempts).toHaveLength(1);
      expect(final.stages.prepare?.attempts?.[0]?.epoch).toBe(1);

      const steerEvents = mocks.observability.events.filter(
        (e) => e.type === 'lifecycle' && e.status === 'steer',
      );
      expect(steerEvents.length).toBeGreaterThanOrEqual(1);
      expect(steerEvents[0]?.steerMessages?.[0]?.by).toBe('alice');
    },
    TEST_TIMEOUT,
  );
});
