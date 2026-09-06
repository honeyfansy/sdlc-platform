/**
 * 集成测试（TestWorkflowEnvironment mock —— 起临时 Temporal server，不起真实 server）。
 *
 * 覆盖（任务验收 1~5）：
 *  1. humanGate 阶段挂 needs-review → submitDecision(approve) → 推进 → 机器阶段自动完成 → 全 done；
 *  2. reject → attempts+1 重入 needs-review → 再次 approve → done；
 *  3. GATE_BLOCKED activity 返回 → 阶段 blocked（不触发自动重试）；
 *  4. 防双跑：二次 start → REJECT_DUPLICATE → WorkflowExecutionAlreadyStartedError / alreadyRunning=true；
 *  5. pause/resume Signal 挂起/恢复。
 *
 * mock 说明：不真实调边车 —— 走真实 executeStageActivity + 内存 mock 的 5 个
 * contracts-internal 接口（ToolExecutor/GateChain/HITL/ArtifactStore/Observability）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import {
  Client,
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdReusePolicy,
} from '@temporalio/client';
import { executeStageActivity, setActivityDeps } from '../src/activities.js';
import { startPipeline, toSnapshot } from '../src/client.js';
import {
  isRunningQuery,
  pauseStageSignal,
  resumeStageSignal,
  retryStageSignal,
  sdlcPipelineWorkflow,
  submitDecisionSignal,
} from '../src/workflows.js';
import {
  crHumanGateTemplate,
  gateBlockedResult,
  makeMockDeps,
  MOCK_SUCCESS,
  singleStageTemplate,
  successResult,
  templateInput,  TASK_QUEUE,
  twoStageTemplate,
  waitForPipeline,
} from './helpers.js';

const HOOK_TIMEOUT = 300_000; // 首次 TestWorkflowEnvironment.createLocal 需下载 temporal-server 二进制
const TEST_TIMEOUT = 60_000;

let env: TestWorkflowEnvironment;
let worker: Worker;
let runPromise: Promise<void>;
let client: Client;
const mocks = makeMockDeps();

function approve(projectId: string, stageId: string, requestId: string) {
  return {
    requestId,
    projectId,
    stageId,
    decision: { decision: 'approve' as const, reviewer: 'reviewer', timestamp: new Date().toISOString() },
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

// ===========================================================================
// 1. humanGate → needs-review → approve → 机器阶段自动完成
// ===========================================================================

describe('sdlcPipelineWorkflow 端到端', () => {
  it(
    'humanGate 开启的阶段挂 needs-review；approve 后推进，机器阶段自动完成，getPipeline 全 done',
    async () => {
      const projectId = 'proj-hg';
      const template = twoStageTemplate({ prepareHumanGate: true });
      const { handle, workflowId, alreadyRunning } = await startPipeline(
        client,
        projectId,
        templateInput(template),
        { taskQueue: TASK_QUEUE },
      );
      expect(alreadyRunning).toBe(false);
      expect(workflowId).toBe(`dlc:${projectId}`);

      // prepare 挂 needs-review（prevStatus=in-progress）；build 未启动
      const mid = await waitForPipeline(
        handle,
        (p) => p.stages.prepare?.status === 'needs-review',
      );
      expect(mid.stages.prepare?.prevStatus).toBe('in-progress');
      expect(mid.stages.build?.status).toBe('pending');
      expect(await handle.query(isRunningQuery)).toBe(true);
      // HITL 已登记人工把关
      expect(mocks.hitl.requests.map((r) => r.stageId)).toContain('prepare');

      // approve → 推进；build 自动完成 → 全 done
      await handle.signal(submitDecisionSignal, approve(projectId, 'prepare', 'r-1'));
      const final = await handle.result();
      expect(final.stages.prepare?.status).toBe('done');
      expect(final.stages.build?.status).toBe('done');
      expect(final.stages.prepare?.prevStatus).toBeUndefined();
      expect(await handle.query(isRunningQuery)).toBe(false);
      expect(mocks.tool.calls.map((c) => c.stageId).sort()).toEqual(['build', 'prepare']);
    },
    TEST_TIMEOUT,
  );

  // =========================================================================
  // 2. reject → attempts+1 重入 needs-review → 再次 approve → done
  // =========================================================================

  it(
    'reject 打回 → attempts+1 重入 needs-review（阶段重执行）→ 再次 approve → done',
    async () => {
      const projectId = 'proj-reject';
      const template = twoStageTemplate({ prepareHumanGate: true });
      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
      });

      await waitForPipeline(handle, (p) => p.stages.prepare?.status === 'needs-review');

      // reject：打回循环（attempts+1，产物版本递增后重执行）
      await handle.signal(submitDecisionSignal, {
        requestId: 'r-reject',
        projectId,
        stageId: 'prepare',
        decision: { decision: 'reject', reviewer: 'reviewer', comment: '返工', timestamp: new Date().toISOString() },
      });
      // 重执行后再次进入 needs-review，且 failure.attempts 已 +1
      const again = await waitForPipeline(
        handle,
        (p) =>
          p.stages.prepare?.status === 'needs-review' &&
          (p.stages.prepare?.failure?.attempts ?? 0) >= 1,
      );
      expect(again.stages.prepare?.failure?.attempts).toBe(1);
      expect(again.stages.prepare?.failure?.code).toBe('REJECTED');
      expect(mocks.tool.calls.filter((c) => c.stageId === 'prepare').length).toBe(2);

      // 再次 approve → 全 done
      await handle.signal(submitDecisionSignal, approve(projectId, 'prepare', 'r-approve'));
      const final = await handle.result();
      expect(final.stages.prepare?.status).toBe('done');
      expect(final.stages.build?.status).toBe('done');
      expect(final.stages.prepare?.failure?.attempts).toBe(1);
    },
    TEST_TIMEOUT,
  );

  // =========================================================================
  // 2b. E1：CR 阶段 submitDecision reject 单独计数（maxCrRejects，独立于 maxRollbacks）
  // =========================================================================

  it(
    'E1：CR 阶段 reject 打回单独计数，超 maxCrRejects 挂起人工（不再打回重跑）',
    async () => {
      const projectId = 'proj-cr-manual';
      const template = crHumanGateTemplate(); // prepare(ai) → code-review(humanGate → needs-review)
      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
        maxCrRejects: 1,
      });
      await waitForPipeline(handle, (p) => p.stages['code-review']?.status === 'needs-review');

      // 第一次 reject：crCount=1 ≤ 1 → 正常打回重跑 → 再次 needs-review（attempts+1）
      await handle.signal(submitDecisionSignal, {
        requestId: 'r-cr-1',
        projectId,
        stageId: 'code-review',
        decision: {
          decision: 'reject',
          reviewer: 'reviewer',
          comment: '再改一版',
          timestamp: new Date().toISOString(),
        },
      });
      const again = await waitForPipeline(
        handle,
        (p) =>
          p.stages['code-review']?.status === 'needs-review' &&
          (p.stages['code-review']?.failure?.attempts ?? 0) >= 1,
      );
      expect(again.stages['code-review']?.failure?.attempts).toBe(1);

      // 第二次 reject：crCount=2 > 1 → 不再打回，阶段保持 needs-review **挂起人工**（CR_REJECT_LIMIT 留痕）
      await handle.signal(submitDecisionSignal, {
        requestId: 'r-cr-2',
        projectId,
        stageId: 'code-review',
        decision: {
          decision: 'reject',
          reviewer: 'reviewer',
          comment: '还是不行',
          timestamp: new Date().toISOString(),
        },
      });
      const limited = await waitForPipeline(
        handle,
        (p) => p.stages['code-review']?.failure?.code === 'CR_REJECT_LIMIT',
      );
      expect(limited.stages['code-review']?.status).toBe('needs-review');
      expect(limited.stages['code-review']?.failure?.reason).toContain('上限');

      // 人工介入恢复路径：approve 放行 → done
      await handle.signal(submitDecisionSignal, approve(projectId, 'code-review', 'r-cr-ok'));
      const final = await handle.result();
      expect(final.stages['code-review']?.status).toBe('done');
      // 打回只发生 1 次（第二次被上限拦截，不重跑）：code-review 执行 2 次（初跑 + 一次重跑）
      expect(mocks.tool.calls.filter((c) => c.stageId === 'code-review').length).toBe(2);
    },
    TEST_TIMEOUT,
  );

  // =========================================================================
  // 3. GATE_BLOCKED → blocked（不触发自动重试）
  // =========================================================================

  it(
    'GATE_BLOCKED activity 返回 → 阶段 blocked，不触发自动重试（工具只调一次）',
    async () => {
      const projectId = 'proj-blocked';
      const template = singleStageTemplate();
      mocks.tool.results['prepare'] = gateBlockedResult('L2 拦截（mock）');

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
      });
      const final = await handle.result();
      expect(final.stages.prepare?.status).toBe('blocked');
      expect(final.stages.prepare?.failure?.code).toBe('GATE_BLOCKED');
      expect(final.stages.prepare?.failure?.retryable).toBe(true);
      // 不自动重试：工具只被调一次
      expect(mocks.tool.calls.filter((c) => c.stageId === 'prepare').length).toBe(1);
      // 工具自带 gateReport=block → GateChain 不再跑
      expect(mocks.gate.calls).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  // =========================================================================
  // 3b. 产物落态：成功阶段把本轮 result.artifacts 合并进 stage state（产物页非空）
  // =========================================================================

  it(
    'SUCCESS 带产物 → done 阶段 artifacts 落态非空（修：worker 路径产物丢失）',
    async () => {
      const projectId = 'proj-artifacts';
      const template = singleStageTemplate();
      mocks.tool.results['prepare'] = successResult({
        status: 'SUCCESS',
        artifacts: [
          {
            artifactId: 'sidecar-prepare-a1b2c3',
            type: 'doc',
            stage: 'prepare',
            version: 'v1',
            uri: 'docs/需求说明书.md',
            checksum: 'abc123',
            producedBy: 'sidecar:test-executor',
            metaHeader: {
              type: 'document',
              stage: 'prepare',
              generated_at: new Date().toISOString(),
              contractVersion: 'v1',
              based_on: { projectId },
            },
          },
        ],
      });

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
      });
      const final = await handle.result();
      expect(final.stages.prepare?.status).toBe('done');
      expect(final.stages.prepare?.artifacts).toHaveLength(1);
      expect(final.stages.prepare?.artifacts[0]?.artifactId).toBe('sidecar-prepare-a1b2c3');
      expect(final.stages.prepare?.artifacts[0]?.uri).toBe('docs/需求说明书.md');
    },
    TEST_TIMEOUT,
  );

  // =========================================================================
  // 3c. 尝试日志（attempts）：失败 → 显式重试 → 成功，每次执行一条留痕
  // =========================================================================

  it(
    'attempts 留痕：首次执行失败 → retry-stage 重试成功 → attempts=[failed, done]',
    async () => {
      const projectId = 'proj-attempts';
      // 双阶段链：prepare 失败时 build 依赖未满足保持 pending → workflow 存活可收 retry signal
      const template = twoStageTemplate();
      // prepare：首次 FAILED（可重试），第二次 SUCCESS；build 缺省 SUCCESS
      mocks.tool.resultsQueue['prepare'] = [
        {
          status: 'FAILED',
          artifacts: [],
          failure: {
            code: 'OPENHANDS_FAILED',
            reason: 'openhands 等待 agent 完成超时（>600s）',
            retryable: true,
          },
          metrics: { tokens: 0, durationMs: 0, retries: 0 },
        },
        MOCK_SUCCESS,
      ];

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
      });
      // 首次执行失败 → prepare failed（build 未启动 → workflow 存活）
      const failed = await waitForPipeline(handle, (p) => p.stages.prepare?.status === 'failed');
      expect(failed.stages.prepare?.failure?.code).toBe('OPENHANDS_FAILED');
      expect(failed.stages.prepare?.attempts?.length).toBe(1);
      expect(failed.stages.prepare?.attempts?.[0]?.status).toBe('failed');
      expect(failed.stages.build?.status).toBe('pending');
      expect(await handle.query(isRunningQuery)).toBe(true);

      // retry-stage → prepare 第二次执行成功 → build 自动完成
      await handle.signal(retryStageSignal, {
        requestId: 'r-retry-attempt',
        projectId,
        stageId: 'prepare',
        reason: '重试',
      });
      const final = await handle.result();
      expect(final.stages.prepare?.status).toBe('done');
      expect(final.stages.prepare?.attempts).toHaveLength(2);
      expect(final.stages.prepare?.attempts?.[0]?.status).toBe('failed');
      expect(final.stages.prepare?.attempts?.[0]?.failure?.code).toBe('OPENHANDS_FAILED');
      expect(final.stages.prepare?.attempts?.[1]?.status).toBe('done');
      expect(final.stages.prepare?.attempts?.[1]?.trigger).toBe('retry');
      expect(final.stages.build?.status).toBe('done');
      // 工具被调 2 次 prepare（一次失败一次成功）+ build 1 次
      expect(mocks.tool.calls.filter((c) => c.stageId === 'prepare').length).toBe(2);
      expect(mocks.tool.calls.filter((c) => c.stageId === 'build').length).toBe(1);
    },
    TEST_TIMEOUT,
  );

  // =========================================================================
  // 4. 防双跑：REJECT_DUPLICATE 语义
  // =========================================================================

  it(
    '防双跑：二次 start → alreadyRunning=true；原始 client.start 抛 WorkflowExecutionAlreadyStartedError',
    async () => {
      const projectId = 'proj-dupe';
      const template = twoStageTemplate({ prepareHumanGate: true }); // 保持运行中，双跑语义确定
      const first = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
      });
      expect(first.alreadyRunning).toBe(false);
      await waitForPipeline(first.handle, (p) => p.stages.prepare?.status === 'needs-review');

      // 二次 startPipeline → 捕获 WorkflowExecutionAlreadyStartedError → 返回原 handle
      const second = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
      });
      expect(second.alreadyRunning).toBe(true);
      expect(second.workflowId).toBe(first.workflowId);

      // 原始 client.workflow.start 直接抛 WorkflowExecutionAlreadyStartedError（REJECT_DUPLICATE）
      const snapshot = toSnapshot(projectId, templateInput(template));
      await expect(
        client.workflow.start(sdlcPipelineWorkflow, {
          workflowId: first.workflowId,
          taskQueue: TASK_QUEUE,
          workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
          args: [{ projectId, snapshot }],
        }),
      ).rejects.toBeInstanceOf(WorkflowExecutionAlreadyStartedError);

      // 收尾：approve 让首次执行完成
      await first.handle.signal(submitDecisionSignal, approve(projectId, 'prepare', 'r-dupe'));
      await first.handle.result();
    },
    TEST_TIMEOUT,
  );

  // =========================================================================
  // 5. pause/resume Signal：挂起/恢复
  // =========================================================================

  it(
    'pauseStage 挂起未就绪阶段（build 不启动）→ resumeStage 恢复 → 完成',
    async () => {
      const projectId = 'proj-pause';
      const template = twoStageTemplate();
      mocks.tool.delayMs = 500; // 给 pause 信号送达留窗口（prepare 的 activity 还在跑）

      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
      });
      // 立即暂停 build（此时 prepare 仍在执行中）
      await handle.signal(pauseStageSignal, { projectId, stageId: 'build', reason: '观察暂停' });

      // prepare 完成，但 build 被暂停 → pipeline 挂起（prepare=done, build=pending 未启动）
      const mid = await waitForPipeline(
        handle,
        (p) => p.stages.prepare?.status === 'done' && p.stages.build?.status === 'pending',
      );
      expect(mid.stages.build?.status).toBe('pending');
      expect(await handle.query(isRunningQuery)).toBe(true);
      expect(mocks.tool.calls.filter((c) => c.stageId === 'build').length).toBe(0);

      // resume → build 运行并完成 → workflow 返回
      await handle.signal(resumeStageSignal, { projectId, stageId: 'build' });
      const final = await handle.result();
      expect(final.stages.build?.status).toBe('done');
      expect(final.stages.prepare?.status).toBe('done');
      expect(mocks.tool.calls.some((c) => c.stageId === 'build')).toBe(true);
      mocks.tool.delayMs = 0;
    },
    TEST_TIMEOUT,
  );

  // =========================================================================
  // 6. retryStage Signal：failed 阶段显式重执行（workflow 保持存活等待信号）
  // =========================================================================

  it(
    'retryStage Signal：failed 阶段显式重执行 → 下游恢复 → 全 done',
    async () => {
      const projectId = 'proj-retry';
      const template = twoStageTemplate();
      // prepare 第一次 FAILED → failed；build 依赖其完成 → 无法就绪，workflow 保持存活
      mocks.tool.results['prepare'] = {
        status: 'FAILED',
        artifacts: [],
        failure: { code: 'EXEC_FAILED', reason: 'mock 执行失败', retryable: false },
        metrics: { tokens: 0, durationMs: 0, retries: 0 },
      };
      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
      });
      await waitForPipeline(
        handle,
        (p) => p.stages.prepare?.status === 'failed' && p.stages.build?.status === 'pending',
      );
      expect(await handle.query(isRunningQuery)).toBe(true); // workflow 存活（等显式信号）
      expect(mocks.tool.calls.filter((c) => c.stageId === 'prepare').length).toBe(1);

      // 修复后显式重试 → prepare 重执行 → done → build 自动完成
      mocks.tool.results['prepare'] = {
        status: 'SUCCESS',
        artifacts: [],
        metrics: { tokens: 0, durationMs: 0, retries: 0 },
      };
      await handle.signal(retryStageSignal, {
        requestId: 'r-retry',
        projectId,
        stageId: 'prepare',
        reason: '修复后重试',
      });
      const final = await handle.result();
      expect(final.stages.prepare?.status).toBe('done');
      expect(final.stages.build?.status).toBe('done');
      expect(mocks.tool.calls.filter((c) => c.stageId === 'prepare').length).toBe(2);
    },
    TEST_TIMEOUT,
  );

  // =========================================================================
  // 7. G-09 长任务心跳：阶段执行前后各发一条 tool-call/heartbeat 观测事件（MVP 探活）
  // =========================================================================

  it(
    '执行一个阶段后，observability 事件流含 heartbeat（tool-call/status=heartbeat，start+end）',
    async () => {
      const projectId = 'proj-heartbeat';
      const { handle } = await startPipeline(
        client,
        projectId,
        templateInput(singleStageTemplate()),
        { taskQueue: TASK_QUEUE },
      );
      const final = await handle.result();
      expect(final.stages.prepare?.status).toBe('done');

      const heartbeats = mocks.observability.events.filter(
        (e) => e.type === 'tool-call' && e.status === 'heartbeat',
      );
      // MVP 语义：执行前后各一条（start 无 metrics；end 记录 durationMs）
      expect(heartbeats.length).toBeGreaterThanOrEqual(2);
      const phases = heartbeats.map((e) => (e as { phase?: string }).phase);
      expect(phases).toContain('start');
      expect(phases).toContain('end');
      // 事件按执行顺序排列：start 在前，end 在后
      expect(phases.indexOf('start')).toBeLessThan(phases.indexOf('end'));
      const end = heartbeats.find((e) => (e as { phase?: string }).phase === 'end');
      expect(end?.metrics?.durationMs).toBeDefined();
    },
    TEST_TIMEOUT,
  );
});
