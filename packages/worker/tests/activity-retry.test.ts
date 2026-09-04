/**
 * 基础设施瞬时失败自动重试（Temporal proxyActivities retry）集成测试：
 * executeStageActivity **抛错**（如边车 HTTP 超时 / 网络抖动 —— tool-client 层
 * SidecarHttpError/SidecarProtocolError/abort 穿透 activity）→ Temporal 按 retry 策略
 * 自动重跑同一次 activity（最大 3 次，30s → 60s 退避，封顶 5m，见
 * workflow-activity-proxy-options.ts），无需停在 failed 等人工点「重试」。
 *
 * 覆盖（验收 #1/#3）：
 *  1. 首次抛错（infra 瞬时故障）、二次成功 → 阶段自动 done；底层工具实际执行 2 次
 *     （证明 activity 抛错自动重试生效，且 workflow 不落 failed）；
 *  2. 配置参数由 workflow-activity-proxy-options.test.ts 单测锁定（maxAttempts=3 等）。
 * 边界（返回值不走 activity 重试，QC-05）：GATE_BLOCKED/FAILED 是 StageResult 返回值，
 * 由 auto-rework.test.ts / workflow.test.ts 覆盖（显式 retry-stage / autoRework），不在本文件。
 *
 * mock 说明：真实 executeStageActivity + 内存 mock 的 5 个 contracts-internal 接口；
 * 用「首次抛错、其后成功」的 MockToolExecutor 模拟瞬时 infra 故障。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { Client } from '@temporalio/client';
import { executeStageActivity, setActivityDeps } from '../src/activities.js';
import { startPipeline } from '../src/client.js';
import { makeMockDeps, singleStageTemplate, successResult, TASK_QUEUE, templateInput } from './helpers.js';

const HOOK_TIMEOUT = 300_000; // 首次 TestWorkflowEnvironment.createLocal 需下载 temporal-server 二进制
// retry 首次退避 30s：首抛错 → +30s 二次执行成功 → 落 done，全程约 31s。
const TEST_TIMEOUT = 90_000;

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

describe('activity 抛错自动重试（infra 瞬时失败）', () => {
  it(
    '首次抛错（模拟边车 HTTP 超时）→ Temporal 自动重试 → 二次成功 → 阶段 done（工具执行 2 次）',
    async () => {
      const projectId = 'proj-infra-retry';
      const template = singleStageTemplate();
      // 覆盖 MockToolExecutor：首次执行抛 infra 错误，其后成功（瞬时故障自愈语义）。
      let attempts = 0;
      mocks.tool.executeStage = async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('边车 HTTP 超时（mock infra，首次失败可重试）');
        }
        return successResult();
      };

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
      });
      const final = await handle.result();
      // 首次抛错已被 proxyActivities retry 消化：不落 failed，自动重跑后 done。
      expect(attempts).toBe(2);
      expect(final.stages.prepare?.status).toBe('done');
      expect(final.stages.prepare?.failure).toBeUndefined();
    },
    TEST_TIMEOUT,
  );
});
