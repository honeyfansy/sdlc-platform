/**
 * 门控调度 + transitionStage Signal 集成测试（阶段 2，TestWorkflowEnvironment mock）。
 *
 * 覆盖（任务验收）：
 *  1. gateManualStages=true：manual 阶段不自动跑，停在 pending 等 transitionStage Signal；
 *     transition 后 pending→done → 下游自动推进 → 全 done；
 *  2. transitionStage 仅对 pending + mode=manual 阶段生效：非 manual（ai）/ 非 pending 目标忽略；
 *  3. transitionStage 幂等（requestId，AT-5）：同 requestId 重复送达不重复流转；
 *  4. gateManualStages=false（默认）：manual 阶段全自动执行（向后兼容）；
 *  5. manual 阶段为最后一个阶段时，transition 后 workflow 正常收尾（不挂死，isAllTerminal 唤醒）。
 *
 * mock 说明：真实 executeStageActivity + 内存 mock 的 5 个 contracts-internal 接口。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { Client } from '@temporalio/client';
import type { FlowTemplate } from '@dlc/contracts';
import { executeStageActivity, setActivityDeps } from '../src/activities.js';
import { startPipeline } from '../src/client.js';
import { getPipelineQuery, transitionStageSignal } from '../src/workflows.js';
import {
  makeMockDeps,
  manualGateTemplate,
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

/** manual 阶段在最后的模板：prepare(ai) → build(manual)（验证 transition 后 workflow 正常收尾）。 */
function manualLastTemplate(): FlowTemplate {
  return {
    id: 'test/manual-last',
    version: 'v1',
    name: '手动收尾链',
    scope: 'project',
    status: 'active',
    nodes: [
      { stageId: 'prepare', libraryRef: 'prepare', dependsOn: [], optional: false, mode: 'ai' },
      {
        stageId: 'build',
        libraryRef: 'develop',
        dependsOn: [{ nodeId: 'prepare', waitFor: 'all' }],
        optional: false,
        mode: 'manual',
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

function transition(projectId: string, stageId: string, requestId: string) {
  return { requestId, projectId, stageId };
}

describe('gateManualStages 门控调度（阶段 2）', () => {
  it(
    'gateManualStages=true：manual 阶段停在 pending 等 transitionStage；流转后下游自动完成',
    async () => {
      const projectId = 'proj-gate';
      const template = manualGateTemplate();
      const { handle, workflowId } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
        gateManualStages: true,
      });
      expect(workflowId).toBe(`dlc:${projectId}`);

      // manual prepare 不自动跑：停在 pending；build 也未启动；工具零调用
      const mid = await waitForPipeline(
        handle,
        (p) => p.stages.prepare?.status === 'pending' && p.stages.build?.status === 'pending',
      );
      expect(mid.stages.prepare?.status).toBe('pending');
      expect(mid.stages.build?.status).toBe('pending');
      expect(mocks.tool.calls.length).toBe(0);
      expect(await handle.query(getPipelineQuery)).toMatchObject({
        stages: { prepare: { status: 'pending' }, build: { status: 'pending' } },
      });

      // 人工上传文档后触发 transitionStage → prepare done → build 自动完成 → 全 done
      await handle.signal(transitionStageSignal, transition(projectId, 'prepare', 'r-1'));
      const final = await handle.result();
      expect(final.stages.prepare?.status).toBe('done');
      expect(final.stages.build?.status).toBe('done');
      expect(mocks.tool.calls.map((c) => c.stageId).sort()).toEqual(['build']);
    },
    TEST_TIMEOUT,
  );

  it(
    'transitionStage 仅对 manual 阶段生效：ai 阶段忽略（build 不被信号流转，仍由调度自动执行）',
    async () => {
      const projectId = 'proj-gate-ai';
      const template = manualGateTemplate();
      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
        gateManualStages: true,
      });
      await waitForPipeline(handle, (p) => p.stages.prepare?.status === 'pending');

      // 对 ai 阶段 build 发 transition → 忽略（build 不被信号流转为 done）
      await handle.signal(transitionStageSignal, transition(projectId, 'build', 'r-ai'));
      const after = await waitForPipeline(
        handle,
        (p) => p.stages.prepare?.status === 'pending' && p.stages.build?.status === 'pending',
      );
      expect(after.stages.build?.status).toBe('pending');
      expect(mocks.tool.calls.length).toBe(0);

      // 流转 manual prepare → build 由调度循环自动执行完成（tool 调用过 build）
      await handle.signal(transitionStageSignal, transition(projectId, 'prepare', 'r-1'));
      const final = await handle.result();
      expect(final.stages.build?.status).toBe('done');
      expect(mocks.tool.calls.some((c) => c.stageId === 'build')).toBe(true);
    },
    TEST_TIMEOUT,
  );

  it(
    'transitionStage 幂等 + 非 pending 忽略：同 requestId 去重（AT-5），新 requestId 对 done 阶段忽略',
    async () => {
      const projectId = 'proj-gate-done';
      const template = manualGateTemplate();
      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
        gateManualStages: true,
      });
      await waitForPipeline(handle, (p) => p.stages.prepare?.status === 'pending');

      // 连发：r-1 首次流转；r-1 重复（processedRequests 幂等去重）；r-2 新 requestId 但阶段已 done（非 pending 忽略）
      await handle.signal(transitionStageSignal, transition(projectId, 'prepare', 'r-1'));
      await handle.signal(transitionStageSignal, transition(projectId, 'prepare', 'r-1'));
      await handle.signal(transitionStageSignal, transition(projectId, 'prepare', 'r-2'));
      const final = await handle.result();
      // 幂等 + 忽略不破坏状态：prepare 恰好 done（仅流转一次），build 自动完成
      expect(final.stages.prepare?.status).toBe('done');
      expect(final.stages.build?.status).toBe('done');
      expect(mocks.tool.calls.map((c) => c.stageId).sort()).toEqual(['build']);
    },
    TEST_TIMEOUT,
  );

  it(
    'gateManualStages 缺省 false：manual 阶段全自动执行（向后兼容，不阻塞）',
    async () => {
      const projectId = 'proj-gate-off';
      const template = manualGateTemplate();
      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE, // 不传 gateManualStages → 全自动
      });
      const final = await handle.result();
      expect(final.stages.prepare?.status).toBe('done');
      expect(final.stages.build?.status).toBe('done');
      // manual 阶段也走了执行体（gateManualStages=false 时 manual 与 ai 同调度）
      expect(mocks.tool.calls.map((c) => c.stageId).sort()).toEqual(['build', 'prepare']);
    },
    TEST_TIMEOUT,
  );

  it(
    'manual 阶段为最后一个阶段时：transition 后 workflow 正常收尾（不挂死）',
    async () => {
      const projectId = 'proj-gate-last';
      const template = manualLastTemplate();
      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
        gateManualStages: true,
      });
      // prepare 自动 done；build（manual）停在 pending 等 transition
      await waitForPipeline(
        handle,
        (p) => p.stages.prepare?.status === 'done' && p.stages.build?.status === 'pending',
      );
      await handle.signal(transitionStageSignal, transition(projectId, 'build', 'r-last'));
      // workflow 必须能返回（全部终态 → 主循环收尾），超时即代表挂死
      const final = await handle.result();
      expect(final.stages.prepare?.status).toBe('done');
      expect(final.stages.build?.status).toBe('done');
    },
    TEST_TIMEOUT,
  );

  // =========================================================================
  // B2：transitionStage 前置校验（prevCheckResult，prev hook 判定结果由 activity/客户端侧传入）
  // =========================================================================

  it(
    'B2：prevCheckResult ok=false → 阶段 blocked 不流转（HOOK_PRE_BLOCKED，下游不推进）',
    async () => {
      const projectId = 'proj-prevblock';
      const template: FlowTemplate = {
        id: 'test/manual-single',
        version: 'v1',
        name: '单手动阶段',
        scope: 'project',
        status: 'active',
        nodes: [
          { stageId: 'prepare', libraryRef: 'prepare', dependsOn: [], optional: false, mode: 'manual' },
        ],
      };
      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
        gateManualStages: true,
      });
      await waitForPipeline(handle, (p) => p.stages.prepare?.status === 'pending');

      // prev hook 校验不过（客户端侧跑 hook 后把判定结果传入）→ blocked，**不流转**
      await handle.signal(transitionStageSignal, {
        requestId: 'r-prev',
        projectId,
        stageId: 'prepare',
        prevCheckResult: { ok: false, violations: ['缺少需求文档', '缺少验收标准'] },
      });
      const final = await handle.result(); // blocked 为终态 → workflow 收尾返回
      expect(final.stages.prepare?.status).toBe('blocked');
      expect(final.stages.prepare?.failure?.code).toBe('HOOK_PRE_BLOCKED');
      expect(final.stages.prepare?.failure?.reason).toBe('缺少需求文档; 缺少验收标准');
      expect(mocks.tool.calls.length).toBe(0); // manual 阶段不跑执行体
    },
    TEST_TIMEOUT,
  );

  it(
    'B2：prevCheckResult ok=true → 前置校验通过，正常流转 done（下游自动完成）',
    async () => {
      const projectId = 'proj-prevok';
      const template = manualGateTemplate();
      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
        gateManualStages: true,
      });
      await waitForPipeline(handle, (p) => p.stages.prepare?.status === 'pending');

      await handle.signal(transitionStageSignal, {
        requestId: 'r-prev-ok',
        projectId,
        stageId: 'prepare',
        prevCheckResult: { ok: true, violations: [] },
      });
      const final = await handle.result();
      expect(final.stages.prepare?.status).toBe('done');
      expect(final.stages.build?.status).toBe('done');
    },
    TEST_TIMEOUT,
  );

  it(
    'B2：prevCheckResult 缺省 undefined → 不做前置校验，正常流转（向后兼容旧调用方）',
    async () => {
      const projectId = 'proj-prevnone';
      const template = manualGateTemplate();
      const { handle } = await startPipeline(client, projectId, templateInput(template), {
        taskQueue: TASK_QUEUE,
        gateManualStages: true,
      });
      await waitForPipeline(handle, (p) => p.stages.prepare?.status === 'pending');
      await handle.signal(transitionStageSignal, transition(projectId, 'prepare', 'r-none'));
      const final = await handle.result();
      expect(final.stages.prepare?.status).toBe('done');
      expect(final.stages.build?.status).toBe('done');
    },
    TEST_TIMEOUT,
  );
});
