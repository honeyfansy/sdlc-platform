/**
 * ADR-016 P1a：崩溃恢复接管（TestWorkflowEnvironment 集成测试）。
 *
 * 断言的是「谁承担恢复责任」，不是「恢复了多少数据」：
 *  1. 执行体死亡（非配置类错误）→ 同一 attempt 内 epoch+1 重投，seq 不增——机器抖动不算人工重做；
 *  2. 接管一次就够：默认 maxTakeovers=1，第二代还死就落 failed 交人工；
 *  3. 配置/协议类错误不接管：换个执行体也是同样的错，重投只是浪费；
 *  4. 预算已烧穿不接管：接管要花钱，先看还剩多少。
 *
 * 这里用 nonRetryable 的 `StageExecutionLost` 模拟「执行体死亡」，是为了跳过 proxyActivities
 * 的 3 次退避重试（30s/60s），否则单条用例要等 ~90s。真实故障形态是 heartbeat 超时
 * （ActivityFailure + TimeoutFailure），在 workflow 侧的判定路径一致：cause 里没有配置类
 * 错误类型 → 可接管。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { ApplicationFailure } from '@temporalio/activity';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { Client } from '@temporalio/client';
import { executeStageActivity, setActivityDeps } from '../src/activities.js';
import { startPipeline } from '../src/client.js';
import { sdlcPipelineWorkflow } from '../src/workflows.js';
import {
  makeMockDeps,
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

/** 模拟执行体死亡：nonRetryable 跳过退避重试，类型不在「不可接管」名单里。 */
const executionLost = (msg: string): Error =>
  ApplicationFailure.create({ message: msg, type: 'StageExecutionLost', nonRetryable: true });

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
  mocks.tool.failWhen = undefined;
  mocks.gate.calls = [];
  mocks.gate.reports = {};
  mocks.hitl.requests = [];
  mocks.observability.events = [];
});

describe('ADR-016 P1a 接管循环', () => {
  it(
    '第 0 代执行体死亡 → 同 attempt 内 epoch=1 接管成功，seq 不增',
    async () => {
      const projectId = 'proj-takeover-ok';
      mocks.tool.results = {
        prepare: successResult(),
        build: successResult(),
      };
      // 第 0 代必死（持续到被接管），第 1 代正常产出。
      mocks.tool.failWhen = (ctx) =>
        (ctx.epoch ?? 0) === 0 ? executionLost('容器被 kill（模拟）') : undefined;

      const { handle } = await startPipeline(client, projectId, templateInput(twoStageTemplate()), {
        taskQueue: TASK_QUEUE,
      });
      const pipeline = await waitForPipeline(handle, (p) =>
        Object.values(p.stages).every((s) => s.status === 'done'),
      );

      // 两代执行体都跑过 prepare，第二代带 epoch=1。
      const prepareCalls = mocks.tool.calls.filter((c) => c.stageId === 'prepare');
      expect(prepareCalls.map((c) => c.ctx.epoch ?? 0)).toEqual([0, 1]);

      const attempt = pipeline.stages.prepare;
      expect(attempt?.status).toBe('done');
      // 关键：只有 1 次尝试（seq=1），epoch 推到 1——接管不是「重做」。
      const history = attempt?.attempts ?? [];
      expect(history).toHaveLength(1);
      expect(history[0]?.seq).toBe(1);
      expect(history[0]?.epoch).toBe(1);

      // 后续阶段照常执行，没被接管事件打断。
      expect(pipeline.stages.build?.status).toBe('done');

      // ADR-016 P1c：接管到达时发出 lifecycle/takeover 事件，带 epoch（实时流可见）；
      // 首跑（epoch=0）不发 takeover。事件同时透传 runId/attempt，供看板按 epoch 分栏。
      // 注：failWhen 对所有阶段生效，build 也会走一次接管 → 每阶段恰一条 takeover。
      const prepareTakeovers = mocks.observability.events.filter(
        (e) => e.type === 'lifecycle' && e.stageId === 'prepare',
      );
      expect(prepareTakeovers).toHaveLength(1);
      expect(prepareTakeovers[0]?.status).toBe('takeover');
      expect(prepareTakeovers[0]?.epoch).toBe(1);
      expect(prepareTakeovers[0]?.attempt).toBe(1);
      expect(prepareTakeovers[0]?.runId).toBe(prepareCalls[1]?.ctx.runId);
      // 首跑（epoch=0）那段没有 lifecycle 事件。
      expect(
        mocks.observability.events.filter((e) => e.type === 'lifecycle' && (e.epoch ?? 0) === 0),
      ).toHaveLength(0);
      // stage-end 事件也带 epoch：接管代的收口归入 epoch>0 栏。
      const stageEnd = mocks.observability.events.find(
        (e) => e.type === 'stage-end' && e.stageId === 'prepare',
      );
      expect(stageEnd?.epoch).toBe(1);
      expect(stageEnd?.status).toBe('success');
    },
    TEST_TIMEOUT,
  );

  it(
    'maxTakeovers=0 → 不接管，直接落 failed（ACTIVITY_ERROR）等人工',
    async () => {
      const projectId = 'proj-takeover-disabled';
      mocks.tool.failWhen = (ctx) =>
        (ctx.epoch ?? 0) === 0 ? executionLost('容器被 kill（模拟）') : undefined;

      const { handle } = await startPipeline(client, projectId, templateInput(twoStageTemplate()), {
        taskQueue: TASK_QUEUE,
        maxTakeovers: 0,
      });
      const pipeline = await waitForPipeline(handle, (p) => p.stages.prepare?.status === 'failed');

      expect(pipeline.stages.prepare?.failure?.code).toBe('ACTIVITY_ERROR');
      // 只跑了一代：没有接管，所以没有第二次调用。
      expect(mocks.tool.calls.filter((c) => c.stageId === 'prepare')).toHaveLength(1);
    },
    TEST_TIMEOUT,
  );

  it(
    '配置类错误（SidecarConfigError）不接管：换执行体也是同一个错',
    async () => {
      const projectId = 'proj-takeover-config';
      mocks.tool.failWhen = () =>
        ApplicationFailure.create({
          message: '模型名不存在',
          type: 'SidecarConfigError',
          nonRetryable: true,
        });

      const { handle } = await startPipeline(client, projectId, templateInput(twoStageTemplate()), {
        taskQueue: TASK_QUEUE,
      });
      const pipeline = await waitForPipeline(handle, (p) => p.stages.prepare?.status === 'failed');

      expect(pipeline.stages.prepare?.status).toBe('failed');
      expect(mocks.tool.calls.filter((c) => c.stageId === 'prepare')).toHaveLength(1);
    },
    TEST_TIMEOUT,
  );

  it(
    '接管一次后再死 → 落 failed：默认上限 1，同 attempt 连续死两次说明是任务本身的问题',
    async () => {
      const projectId = 'proj-takeover-twice';
      // 两代都死：第 0 代触发接管，第 1 代是最后一发子弹。
      mocks.tool.failWhen = () => executionLost('容器被 kill（模拟）');

      const { handle } = await startPipeline(client, projectId, templateInput(twoStageTemplate()), {
        taskQueue: TASK_QUEUE,
      });
      const pipeline = await waitForPipeline(handle, (p) => p.stages.prepare?.status === 'failed');

      expect(pipeline.stages.prepare?.failure?.code).toBe('ACTIVITY_ERROR');
      expect(pipeline.stages.prepare?.failure?.reason).toContain('已接管 1 次仍失败');
      expect(mocks.tool.calls.filter((c) => c.stageId === 'prepare')).toHaveLength(2);
      const history = pipeline.stages.prepare?.attempts ?? [];
      expect(history).toHaveLength(1);
      expect(history[0]?.status).toBe('failed');
      // epoch = 最后一次执行的代号：0=首跑，1=被接管过 1 次（第 1 代也是死的）。
      expect(history[0]?.epoch).toBe(1);
    },
    TEST_TIMEOUT,
  );
});