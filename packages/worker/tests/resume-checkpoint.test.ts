/**
 * G-18 断点续跑显式观测点（getResumeCheckpoint Query）集成测试。
 *
 * 覆盖（任务验收）：
 *  1. 部分阶段 done + 一个阶段 needs-review（其余 pending）→ checkpoint 正确给出
 *     completedStages / needsReviewStages / inFlightStage(undefined) / terminal=false；
 *  2. 阶段执行中（activity 未返回）→ inFlightStage 指向进行中阶段；
 *  3. 续跑完成（approve → 下游自动推进 → 全终态）→ terminal=true、无挂起、无进行中。
 *
 * mock 说明：与 workflow.test.ts 同款 —— 真实 executeStageActivity + 内存 mock 的
 * 5 个 contracts-internal 接口（不起真实边车/Temporal server）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { Client } from '@temporalio/client';
import type { FlowTemplate } from '@dlc/contracts';
import { executeStageActivity, setActivityDeps } from '../src/activities.js';
import { startPipeline } from '../src/client.js';
import { getResumeCheckpointQuery, submitDecisionSignal } from '../src/workflows.js';
import {
  makeMockDeps,
  singleStageTemplate,
  TASK_QUEUE,
  templateInput,
  waitForCheckpoint,
  waitForPipeline,
} from './helpers.js';

const HOOK_TIMEOUT = 300_000; // 首次 TestWorkflowEnvironment.createLocal 需下载 temporal-server 二进制
const TEST_TIMEOUT = 60_000;

let env: TestWorkflowEnvironment;
let worker: Worker;
let runPromise: Promise<void>;
let client: Client;
const mocks = makeMockDeps();

/** 三阶段链：requirement（机器，自动 done）→ architecture（humanGate 挂起）→ develop（依赖 architecture）。 */
function resumeTemplate(): FlowTemplate {
  return {
    id: 'test/resume-checkpoint',
    version: 'v1',
    name: '断点续跑观测模板',
    scope: 'project',
    status: 'active',
    nodes: [
      { stageId: 'requirement', libraryRef: 'requirement', dependsOn: [], optional: false, mode: 'ai' },
      {
        stageId: 'architecture',
        libraryRef: 'architecture',
        dependsOn: [{ nodeId: 'requirement', waitFor: 'all' }],
        optional: false,
        mode: 'ai',
        config: { humanGate: { enabled: true } },
      },
      {
        stageId: 'develop',
        libraryRef: 'develop',
        dependsOn: [{ nodeId: 'architecture', waitFor: 'all' }],
        optional: false,
        mode: 'ai',
      },
    ],
  };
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
    // SDK 1.23：Worker.create 不会自动开始轮询 —— 必须 run()（后台运行，shutdown 时 resolve）。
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

describe('getResumeCheckpoint（G-18 断点续跑显式观测点）', () => {
  it(
    '部分 done + 一个 needs-review → completedStages/needsReviewStages 正确、terminal=false',
    async () => {
      const projectId = 'proj-checkpoint';
      const { handle, workflowId } = await startPipeline(
        client,
        projectId,
        templateInput(resumeTemplate()),
        { taskQueue: TASK_QUEUE },
      );

      // requirement 自动 done；architecture 挂 needs-review；develop 因依赖未就绪保持 pending
      const mid = await waitForPipeline(handle, (p) => p.stages.architecture?.status === 'needs-review');
      expect(mid.stages.requirement?.status).toBe('done');
      expect(mid.stages.develop?.status).toBe('pending');

      const cp = await handle.query(getResumeCheckpointQuery);
      expect(cp.workflowId).toBe(workflowId);
      expect(cp.projectId).toBe(projectId);
      expect(cp.completedStages).toEqual(['requirement']);
      expect(cp.needsReviewStages).toEqual(['architecture']);
      expect(cp.inFlightStage).toBeUndefined();
      expect(cp.terminal).toBe(false);

      // 续跑：approve architecture → develop 自动完成 → 全终态（断点消失）
      await handle.signal(submitDecisionSignal, {
        requestId: 'r-cp-1',
        projectId,
        stageId: 'architecture',
        decision: { decision: 'approve', reviewer: 'reviewer', timestamp: new Date().toISOString() },
      });
      const final = await handle.result();
      expect(final.stages.develop?.status).toBe('done');

      const done = await handle.query(getResumeCheckpointQuery);
      expect(done.terminal).toBe(true);
      expect(done.completedStages).toEqual(['requirement', 'architecture', 'develop']);
      expect(done.needsReviewStages).toEqual([]);
      expect(done.inFlightStage).toBeUndefined();
    },
    TEST_TIMEOUT,
  );

  it(
    '阶段执行中（activity 未返回）→ inFlightStage 指向进行中阶段',
    async () => {
      const projectId = 'proj-inflight';
      mocks.tool.delayMs = 3000; // 拉长执行窗口，供查询观察到 in-progress
      const { handle } = await startPipeline(
        client,
        projectId,
        templateInput(singleStageTemplate()),
        { taskQueue: TASK_QUEUE },
      );

      const cp = await waitForCheckpoint(handle, (c) => c.inFlightStage !== undefined);
      expect(cp.inFlightStage).toBe('prepare');
      expect(cp.completedStages).toEqual([]);
      expect(cp.needsReviewStages).toEqual([]);
      expect(cp.terminal).toBe(false);

      const final = await handle.result();
      expect(final.stages.prepare?.status).toBe('done');
      const done = await handle.query(getResumeCheckpointQuery);
      expect(done.terminal).toBe(true);
      expect(done.completedStages).toEqual(['prepare']);
      expect(done.inFlightStage).toBeUndefined();
    },
    TEST_TIMEOUT,
  );
});
