/**
 * ADR-002 行动11/12（worker 侧安全部分）testCodeIntent 集成测试。
 *
 * 覆盖（任务 A 验收）：
 *  1. 落态合并：test-strategy StageResult 携带 testCodeIntent → StageState.testCodeIntent 落态
 *     （automation 显式落、none 显式落、result 未携带 → state 不写该字段保持 optional）；
 *  2. buildStageContext 透传：下游 test-case 的 ctx.testCodeIntent 取 dependsOn 上游
 *     test-strategy（done 且 testCodeIntent !== undefined）的值（automation）；
 *  3. 上游无 intent：test-strategy 未产出 testCodeIntent → 下游 ctx 不填该字段；
 *  4. needs-review → approve 路径不丢意图（state 转移全经 ...state 展开，落态字段随行）。
 *
 * mock 说明：与 workflow.test.ts / resume-checkpoint.test.ts 同款 —— 真实 executeStageActivity
 * + 内存 mock 的 5 个 contracts-internal 接口（不起真实边车/Temporal server）。
 * 约束：不触碰 orc-flow/flow-engine.ts（行动 12 的 orc-flow 落态/ctx 透传留待后续协调）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { Client } from '@temporalio/client';
import type { FlowTemplate } from '@dlc/contracts';
import { executeStageActivity, setActivityDeps } from '../src/activities.js';
import { startPipeline } from '../src/client.js';
import { submitDecisionSignal } from '../src/workflows.js';
import {
  makeMockDeps,
  MOCK_SUCCESS,
  successResult,
  TASK_QUEUE,
  templateInput,
  waitForPipeline,
} from './helpers.js';

const HOOK_TIMEOUT = 300_000; // 首次 TestWorkflowEnvironment.createLocal 需下载 temporal-server 二进制
const TEST_TIMEOUT = 60_000;

let env: TestWorkflowEnvironment;
let worker: Worker;
let runPromise: Promise<void>;
let client: Client;
const mocks = makeMockDeps();

/**
 * 双阶段链：test-strategy（两拍第一拍，声明测试代码接入意图）→ test-case
 * （下游消费上游 testCodeIntent）。strategyHumanGate 开启时 test-strategy 挂 needs-review。
 */
function intentTemplate(overrides: { strategyHumanGate?: boolean } = {}): FlowTemplate {
  return {
    id: 'test/test-code-intent',
    version: 'v1',
    name: 'testCodeIntent 链',
    scope: 'project',
    status: 'active',
    nodes: [
      {
        stageId: 'test-strategy',
        libraryRef: 'test-strategy',
        dependsOn: [],
        optional: false,
        mode: 'ai',
        config: overrides.strategyHumanGate === true ? { humanGate: { enabled: true } } : undefined,
      },
      {
        stageId: 'test-case',
        libraryRef: 'test-case',
        dependsOn: [{ nodeId: 'test-strategy', waitFor: 'all' }],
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
  mocks.tool.resultsQueue = {};
  mocks.tool.delayMs = 0;
  mocks.gate.calls = [];
  mocks.gate.reports = {};
  mocks.hitl.requests = [];
  mocks.observability.events = [];
});

describe('testCodeIntent（ADR-002 行动11，worker 侧）', () => {
  it(
    'test-strategy 产出 automation → StageState 落态 automation，下游 test-case ctx 透传 automation',
    async () => {
      const projectId = 'proj-intent-auto';
      mocks.tool.results['test-strategy'] = successResult({ testCodeIntent: 'automation' });

      const { handle } = await startPipeline(client, projectId, templateInput(intentTemplate()), {
        taskQueue: TASK_QUEUE,
      });
      const final = await handle.result();
      // 落态合并：result.testCodeIntent !== undefined → StageState.testCodeIntent 写入
      expect(final.stages['test-strategy']?.status).toBe('done');
      expect(final.stages['test-strategy']?.testCodeIntent).toBe('automation');
      // ctx 透传：buildStageContext 取 dependsOn 上游（done + testCodeIntent!==undefined）
      const testCaseCall = mocks.tool.calls.find((c) => c.stageId === 'test-case');
      expect(testCaseCall?.ctx.testCodeIntent).toBe('automation');
      expect(final.stages['test-case']?.status).toBe('done');
    },
    TEST_TIMEOUT,
  );

  it(
    'test-strategy 显式落 none → StageState 落 none，下游 ctx 沿用 none（显式声明优先）',
    async () => {
      const projectId = 'proj-intent-none';
      mocks.tool.results['test-strategy'] = successResult({ testCodeIntent: 'none' });

      const { handle } = await startPipeline(client, projectId, templateInput(intentTemplate()), {
        taskQueue: TASK_QUEUE,
      });
      const final = await handle.result();
      expect(final.stages['test-strategy']?.testCodeIntent).toBe('none');
      const testCaseCall = mocks.tool.calls.find((c) => c.stageId === 'test-case');
      expect(testCaseCall?.ctx.testCodeIntent).toBe('none');
    },
    TEST_TIMEOUT,
  );

  it(
    '上游 result 未携带 testCodeIntent → 上游 state 不写该字段（optional），下游 ctx 不填',
    async () => {
      const projectId = 'proj-intent-missing';
      // 缺省 SUCCESS（无 testCodeIntent）：模拟存量/未接 git 链路的 test-strategy
      mocks.tool.results['test-strategy'] = MOCK_SUCCESS;

      const { handle } = await startPipeline(client, projectId, templateInput(intentTemplate()), {
        taskQueue: TASK_QUEUE,
      });
      const final = await handle.result();
      expect(final.stages['test-strategy']?.status).toBe('done');
      expect(final.stages['test-strategy']?.testCodeIntent).toBeUndefined();
      const testCaseCall = mocks.tool.calls.find((c) => c.stageId === 'test-case');
      expect(testCaseCall?.ctx.testCodeIntent).toBeUndefined();
    },
    TEST_TIMEOUT,
  );

  it(
    'needs-review 挂起时意图随落态存在，人工 approve 收口 done 后不丢（state 转移保字段）',
    async () => {
      const projectId = 'proj-intent-gate';
      mocks.tool.results['test-strategy'] = successResult({ testCodeIntent: 'automation' });

      const { handle } = await startPipeline(
        client,
        projectId,
        templateInput(intentTemplate({ strategyHumanGate: true })),
        { taskQueue: TASK_QUEUE },
      );
      // 第一拍完成 + 人工把关挂起：落态合并发生在 needs-review（landedOk 分支）
      const mid = await waitForPipeline(handle, (p) => p.stages['test-strategy']?.status === 'needs-review');
      expect(mid.stages['test-strategy']?.testCodeIntent).toBe('automation');
      expect(mid.stages['test-case']?.status).toBe('pending');

      // 人工 approve → done；testCodeIntent 不应在 applyDecision 的 ...state 展开中丢失
      await handle.signal(submitDecisionSignal, {
        requestId: 'r-intent-gate-1',
        projectId,
        stageId: 'test-strategy',
        decision: {
          decision: 'approve',
          reviewer: 'reviewer',
          timestamp: new Date().toISOString(),
        },
      });
      const final = await handle.result();
      expect(final.stages['test-strategy']?.status).toBe('done');
      expect(final.stages['test-strategy']?.testCodeIntent).toBe('automation');
      // 下游在 approve 后才执行 → ctx 仍透传 automation
      const testCaseCall = mocks.tool.calls.find((c) => c.stageId === 'test-case');
      expect(testCaseCall?.ctx.testCodeIntent).toBe('automation');
    },
    TEST_TIMEOUT,
  );
});
