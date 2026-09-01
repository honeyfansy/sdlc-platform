/**
 * 小循环自动回流（#2）集成测试：失败可重试 + 节点配置 rejectToStepKey → 自动回退重跑。
 *
 * 覆盖（任务验收）：
 *  1. autoRework=true：build FAILED(retryable) + rejectToStepKey='prepare' → 自动 rollbackTo
 *     prepare 重跑 → build 重跑（第二次 SUCCESS）→ 全 done；prepare/build 各执行 2 次；
 *  2. autoRework 缺省 false：build FAILED 保持 failed，不自动回流（向后兼容）；
 *  3. maxRollbacks 上限：build 持续失败 → 回退 N 次后停止，build 保持 failed 挂起人工（防死循环）；
 *  4. GATE_BLOCKED(retryable) 同样触发自动回流（门禁阻断可回退）。
 *
 * mock 说明：真实 executeStageActivity + 内存 mock 的 5 个 contracts-internal 接口；
 * MockToolExecutor.resultsQueue 按调用顺序出结果（首次 FAILED、二次 SUCCESS）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { Client } from '@temporalio/client';
import { executeStageActivity, setActivityDeps } from '../src/activities.js';
import { startPipeline } from '../src/client.js';
import {
  crReworkTemplate,
  gateBlockedResult,
  makeMockDeps,
  reworkTemplate,
  TASK_QUEUE,
  templateInput,
} from './helpers.js';

const HOOK_TIMEOUT = 300_000; // 首次 TestWorkflowEnvironment.createLocal 需下载 temporal-server 二进制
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
  mocks.tool.resultsQueue = {};
  mocks.tool.delayMs = 0;
  mocks.gate.calls = [];
  mocks.gate.reports = {};
  mocks.hitl.requests = [];
  mocks.observability.events = [];
});

describe('autoRework 小循环自动回流（#2）', () => {
  it(
    'autoRework=true：build 失败(retryable) → 自动回退 prepare 重跑 → build 重跑成功 → 全 done',
    async () => {
      const projectId = 'proj-rework';
      const template = reworkTemplate();
      // build 首次 FAILED、二次 SUCCESS（队列语义）
      mocks.tool.resultsQueue['build'] = [
        {
          status: 'FAILED',
          artifacts: [],
          failure: { code: 'EXEC_FAILED', reason: 'mock 执行失败', retryable: true },
          metrics: { tokens: 0, durationMs: 0, retries: 0 },
        },
        {
          status: 'SUCCESS',
          artifacts: [],
          metrics: { tokens: 0, durationMs: 0, retries: 0 },
        },
      ];

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
        autoRework: true,
      });
      const final = await handle.result();
      expect(final.stages.prepare?.status).toBe('done');
      expect(final.stages.build?.status).toBe('done');
      // 回流路径：prepare(1) → build(1) FAILED → 回退 → prepare(2) → build(2) SUCCESS
      expect(mocks.tool.calls.filter((c) => c.stageId === 'prepare').length).toBe(2);
      expect(mocks.tool.calls.filter((c) => c.stageId === 'build').length).toBe(2);
    },
    TEST_TIMEOUT,
  );

  it(
    'autoRework 缺省 false：build 失败保持 failed，不自动回流（向后兼容）',
    async () => {
      const projectId = 'proj-rework-off';
      const template = reworkTemplate();
      mocks.tool.results['build'] = {
        status: 'FAILED',
        artifacts: [],
        failure: { code: 'EXEC_FAILED', reason: 'mock 执行失败', retryable: true },
        metrics: { tokens: 0, durationMs: 0, retries: 0 },
      };

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE, // 不传 autoRework → 默认 false
      });
      const final = await handle.result();
      expect(final.stages.prepare?.status).toBe('done');
      expect(final.stages.build?.status).toBe('failed');
      expect(final.stages.build?.failure?.code).toBe('EXEC_FAILED');
      // 只执行一轮：prepare×1、build×1，无自动回退
      expect(mocks.tool.calls.filter((c) => c.stageId === 'prepare').length).toBe(1);
      expect(mocks.tool.calls.filter((c) => c.stageId === 'build').length).toBe(1);
    },
    TEST_TIMEOUT,
  );

  it(
    'maxRollbacks 防死循环：build 持续失败 → 回退 N 次后停止，build 保持 failed 挂起人工',
    async () => {
      const projectId = 'proj-rework-cap';
      const template = reworkTemplate();
      mocks.tool.results['build'] = {
        status: 'FAILED',
        artifacts: [],
        failure: { code: 'EXEC_FAILED', reason: 'mock 持续失败', retryable: true },
        metrics: { tokens: 0, durationMs: 0, retries: 0 },
      };

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
        autoRework: true,
        maxRollbacks: 2,
      });
      // 回退 2 次后（count=3 > 2）停止：prepare 共 3 轮、build 共 3 轮，最终 build failed
      const final = await handle.result();
      expect(final.stages.build?.status).toBe('failed');
      expect(mocks.tool.calls.filter((c) => c.stageId === 'prepare').length).toBe(3);
      expect(mocks.tool.calls.filter((c) => c.stageId === 'build').length).toBe(3);
    },
    TEST_TIMEOUT,
  );

  it(
    'GATE_BLOCKED(retryable) 同样触发自动回流（门禁阻断可回退）',
    async () => {
      const projectId = 'proj-rework-gate';
      const template = reworkTemplate();
      // build 首次 GATE_BLOCKED、二次 SUCCESS
      mocks.tool.resultsQueue['build'] = [
        gateBlockedResult('L2 拦截（mock，可回退）'),
        {
          status: 'SUCCESS',
          artifacts: [],
          metrics: { tokens: 0, durationMs: 0, retries: 0 },
        },
      ];

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
        autoRework: true,
      });
      const final = await handle.result();
      expect(final.stages.prepare?.status).toBe('done');
      expect(final.stages.build?.status).toBe('done');
      expect(mocks.tool.calls.filter((c) => c.stageId === 'prepare').length).toBe(2);
      expect(mocks.tool.calls.filter((c) => c.stageId === 'build').length).toBe(2);
      // 首次 build 由工具自带 gateReport=block（GateChain 不跑）；二次 build SUCCESS 无 gateReport → 跑一次
      expect(mocks.gate.calls.filter((s) => s === 'build').length).toBe(1);
    },
    TEST_TIMEOUT,
  );

  it(
    '不可重试失败（retryable=false）不触发自动回流（走人工拍板语义）',
    async () => {
      const projectId = 'proj-rework-noretry';
      const template = reworkTemplate();
      mocks.tool.results['build'] = {
        status: 'FAILED',
        artifacts: [],
        failure: { code: 'EXEC_FAILED', reason: '不可重试失败', retryable: false },
        metrics: { tokens: 0, durationMs: 0, retries: 0 },
      };

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
        autoRework: true,
      });
      const final = await handle.result();
      expect(final.stages.build?.status).toBe('failed');
      // 不可重试 → 不自动回退：prepare/build 各只执行 1 次
      expect(mocks.tool.calls.filter((c) => c.stageId === 'prepare').length).toBe(1);
      expect(mocks.tool.calls.filter((c) => c.stageId === 'build').length).toBe(1);
    },
    TEST_TIMEOUT,
  );

  // =========================================================================
  // E1：CR 阶段打回单独计数（maxCrRejects，独立于 maxRollbacks）
  // =========================================================================

  it(
    'E1：CR 阶段 verdict=reject 自动回流受 maxCrRejects 单独上限约束（超限挂起人工）',
    async () => {
      const projectId = 'proj-cr-reject';
      const template = crReworkTemplate();
      mocks.tool.results['code-review'] = {
        status: 'FAILED',
        artifacts: [],
        failure: { code: 'EXEC_FAILED', reason: 'verdict=reject', retryable: true },
        metrics: { tokens: 0, durationMs: 0, retries: 0 },
      };

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
        autoRework: true,
        maxCrRejects: 1,
      });
      const final = await handle.result();
      expect(final.stages['code-review']?.status).toBe('failed');
      // CR 打回 1 次（count=1 ≤ 1）后第 2 次超限（count=2 > 1）：不再自动回流，阶段保持 failed 挂起人工
      expect(mocks.tool.calls.filter((c) => c.stageId === 'prepare').length).toBe(2);
      expect(mocks.tool.calls.filter((c) => c.stageId === 'build').length).toBe(2);
      expect(mocks.tool.calls.filter((c) => c.stageId === 'code-review').length).toBe(2);
    },
    TEST_TIMEOUT,
  );

  it(
    'E1：非 CR 阶段打回不受 maxCrRejects 约束（仍按 maxRollbacks 回流）',
    async () => {
      const projectId = 'proj-cr-none';
      const template = reworkTemplate(); // build（非 CR）失败回退 prepare
      mocks.tool.results['build'] = {
        status: 'FAILED',
        artifacts: [],
        failure: { code: 'EXEC_FAILED', reason: '持续失败', retryable: true },
        metrics: { tokens: 0, durationMs: 0, retries: 0 },
      };

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
        autoRework: true,
        maxCrRejects: 1, // CR 上限极小也不影响非 CR 阶段
        maxRollbacks: 2,
      });
      const final = await handle.result();
      expect(final.stages.build?.status).toBe('failed');
      // 非 CR 阶段走 maxRollbacks 上限：回退 2 次后停止（prepare/build 各 3 轮）
      expect(mocks.tool.calls.filter((c) => c.stageId === 'prepare').length).toBe(3);
      expect(mocks.tool.calls.filter((c) => c.stageId === 'build').length).toBe(3);
    },
    TEST_TIMEOUT,
  );

  // =========================================================================
  // E2：打回次数按阶段（模板）可配置（reworkLimits 纯数据映射）
  // =========================================================================

  it(
    'E2：reworkLimits 按目标阶段覆盖 maxRollbacks（rollbackTo 取目标阶段上限）',
    async () => {
      const projectId = 'proj-limits';
      const template = reworkTemplate(); // build 回退目标 = prepare
      mocks.tool.results['build'] = {
        status: 'FAILED',
        artifacts: [],
        failure: { code: 'EXEC_FAILED', reason: '持续失败', retryable: true },
        metrics: { tokens: 0, durationMs: 0, retries: 0 },
      };

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
        autoRework: true,
        // 全局默认 maxRollbacks=3，但目标阶段 prepare 覆盖为 1 → 回退 1 次后停止
        reworkLimits: { prepare: { maxRollbacks: 1 } },
      });
      const final = await handle.result();
      expect(final.stages.build?.status).toBe('failed');
      // 回退 1 次（count=2 > 1 停止）：prepare/build 各 2 轮
      expect(mocks.tool.calls.filter((c) => c.stageId === 'prepare').length).toBe(2);
      expect(mocks.tool.calls.filter((c) => c.stageId === 'build').length).toBe(2);
    },
    TEST_TIMEOUT,
  );

  it(
    'E2：reworkLimits 按 CR 阶段覆盖 maxCrRejects（CR 打回检查取 CR 阶段自身上限）',
    async () => {
      const projectId = 'proj-cr-limits';
      const template = crReworkTemplate();
      mocks.tool.results['code-review'] = {
        status: 'FAILED',
        artifacts: [],
        failure: { code: 'EXEC_FAILED', reason: 'verdict=reject', retryable: true },
        metrics: { tokens: 0, durationMs: 0, retries: 0 },
      };

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
        autoRework: true,
        // 全局默认 maxCrRejects=3，但 CR 阶段覆盖为 2 → 打回 2 次后停止
        reworkLimits: { 'code-review': { maxCrRejects: 2 } },
      });
      const final = await handle.result();
      expect(final.stages['code-review']?.status).toBe('failed');
      // CR 打回 2 次（count 1,2 ≤ 2）后第 3 次超限（count=3 > 2）：不再自动回流
      expect(mocks.tool.calls.filter((c) => c.stageId === 'prepare').length).toBe(3);
      expect(mocks.tool.calls.filter((c) => c.stageId === 'build').length).toBe(3);
      expect(mocks.tool.calls.filter((c) => c.stageId === 'code-review').length).toBe(3);
    },
    TEST_TIMEOUT,
  );
});
