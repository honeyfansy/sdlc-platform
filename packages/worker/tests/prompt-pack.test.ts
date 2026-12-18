/**
 * ADR-014 D3-1：worker 路径的 promptRef 解析注入（activity 内执行——workflow sandbox 不能做 I/O）。
 * 1. promptRef 配置 + 注入 resolvePromptPack → executeStage 收到的 ctx.promptPack 即解析结果；
 * 2. 配置了 promptRef 但未注入解析器 → PromptConfigError（nonRetryable，不可接管）→ 阶段 failed，
 *    不静默回落内置模板、也不白白接管重投。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { Client } from '@temporalio/client';
import type { FlowTemplate } from '@dlc/contracts';
import { executeStageActivity, setActivityDeps } from '../src/activities.js';
import { startPipeline } from '../src/client.js';
import { sdlcPipelineWorkflow } from '../src/workflows.js';
import {
  makeMockDeps,
  TASK_QUEUE,
  templateInput,
  waitForPipeline,
} from './helpers.js';

const HOOK_TIMEOUT = 300_000;
const TEST_TIMEOUT = 60_000;

let env: TestWorkflowEnvironment;
let worker: Worker;
let runPromise: Promise<void>;
let client: Client;
const mocks = makeMockDeps();

function promptTemplate(promptRef: string): FlowTemplate {
  return {
    id: 'test/prompt-pack',
    version: 'v1',
    name: 'promptPack 单阶段',
    scope: 'project',
    status: 'active',
    nodes: [
      {
        stageId: 'prepare',
        libraryRef: 'prepare',
        dependsOn: [],
        optional: false,
        mode: 'ai',
        config: { promptRef },
      },
    ],
  };
}

const PACK = {
  systemSkeleton: '平台骨架',
  teamConventions: '团队约定（数据）',
  stageTask: '团队阶段任务',
  systemConstraints: '系统约束（恒为最后一段）',
};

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
  mocks.deps.resolvePromptPack = undefined;
});

describe('ADR-014 D3-1 worker promptRef 解析注入', () => {
  it(
    '注入解析器 → promptPack 随 StageContext 下发到 ToolExecutor',
    async () => {
      const seen: Array<[string, string]> = [];
      mocks.deps.resolvePromptPack = async (ref, stageId) => {
        seen.push([ref, stageId]);
        return PACK;
      };

      const { handle } = await startPipeline(
        client,
        'proj-prompt-pack',
        templateInput(promptTemplate('team-prepare')),
        { taskQueue: TASK_QUEUE },
      );
      const pipeline = await waitForPipeline(handle, (p) => p.stages.prepare?.status === 'done');

      expect(pipeline.stages.prepare?.status).toBe('done');
      expect(seen).toEqual([['team-prepare', 'prepare']]);
      const call = mocks.tool.calls.find((c) => c.stageId === 'prepare');
      expect(call?.ctx.promptPack).toEqual(PACK);
    },
    TEST_TIMEOUT,
  );

  it(
    '未注入解析器 → PromptConfigError 不可接管，阶段直接 failed（不静默回落）',
    async () => {
      const { handle } = await startPipeline(
        client,
        'proj-prompt-missing-resolver',
        templateInput(promptTemplate('team-prepare')),
        { taskQueue: TASK_QUEUE },
      );
      const pipeline = await waitForPipeline(handle, (p) => {
        const s = p.stages.prepare;
        return s?.status === 'failed' || s?.status === 'done';
      });

      expect(pipeline.stages.prepare?.status).toBe('failed');
      expect(pipeline.stages.prepare?.failure?.reason ?? '').toContain('resolvePromptPack');
      // 解析失败发生在执行体调用之前：工具一次都没跑，也没触发接管（attempt.epoch 仍为 0）。
      expect(mocks.tool.calls.filter((c) => c.stageId === 'prepare')).toHaveLength(0);
      expect(pipeline.stages.prepare?.attempts?.[0]?.epoch ?? 0).toBe(0);
    },
    TEST_TIMEOUT,
  );
});
