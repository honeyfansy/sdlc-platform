/**
 * worker.ts —— Temporal Worker 启动（组合根装配）。
 *
 * 职责（ADR-001）：Worker.create({ connection, namespace, taskQueue, workflowsPath, activities })
 * → run()。workflow 代码经 `workflowsPath` 由 worker 内建 bundler（webpack + swc）打包进
 * V8 sandbox；activity 在本进程内注册。
 *
 * 装配（与 @dlc/api 的 assemble() 等价但独立 —— worker 是独立组合根，不 import api）：
 *   ArtifactStoreImpl(InMemoryStorage) ← M-ORC-04
 *   ObservabilityImpl(MemoryJsonlSink) ← M-XCUT-01
 *   GateChainImpl({artifactStore, observability}) ← M-ORC-02（l3Evaluator 缺省 MockEvaluator）
 *   HITLOrchestratorImpl({artifactStore, observability}) ← M-ORC-03
 *   SidecarHttpClient ← M-TOOL-01（真实边车 HTTP 客户端，共享包 @dlc/tool-client）
 *
 * 真实 Temporal server 联调：`createWorker({ connection, taskQueue })` 即可（environment 起来即接）。
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StageConfig, StageContext, StageResult } from '@dlc/contracts';
import type { ToolExecutor, ToolHealth } from '@dlc/contracts-internal';
import { ArtifactStoreImpl, InMemoryStorage } from '@dlc/orc-artifact';
import { GateChainImpl } from '@dlc/orc-gate';
import { HITLOrchestratorImpl } from '@dlc/orc-human';
import { MemoryJsonlSink, ObservabilityImpl } from '@dlc/observability';
import {
  InMemoryPromptLibrary,
  resolvePromptPack as resolvePromptPackFromLibrary,
  seedBaselines,
} from '@dlc/prompt-library';
import { SidecarHttpClient } from '@dlc/tool-client';
import { Worker, type NativeConnection } from '@temporalio/worker';
import { executeStageActivity, setActivityDeps, type ActivityDeps } from './activities.js';

// ---------------------------------------------------------------------------
// 默认装配（内存实现 + 真实边车 HTTP 客户端；DB/Langfuse 留集成阶段）
// ---------------------------------------------------------------------------

/**
 * 确定性占位 ToolExecutor（M-TOOL-01 接缝实现）：全部 SUCCESS、无产物。
 * 保留导出供测试/确定性回退使用（默认装配已切换到真实边车 SidecarHttpClient）。
 */
export class StubToolExecutor implements ToolExecutor {
  async executeStage(_ctx: StageContext, _cfg: StageConfig): Promise<StageResult> {
    return {
      status: 'SUCCESS',
      artifacts: [],
      metrics: { tokens: 0, durationMs: 0, retries: 0 },
    };
  }

  async health(): Promise<ToolHealth> {
    return { ok: true, modelTemplate: 'stub' };
  }
}

/**
 * 默认 Activity 依赖装配（可整体覆写：`createWorker({ deps })`）。
 * toolExecutor = 真实边车 SidecarHttpClient（baseUrl 缺省读 env DLC_SIDECAR_BASE，
 * 再缺省 http://localhost:8000；构造不发网络请求，executeStage/health 时才调边车）。
 */
export function defaultActivityDeps(): ActivityDeps {
  const artifactStore = new ArtifactStoreImpl(new InMemoryStorage());
  const observability = new ObservabilityImpl({ sink: new MemoryJsonlSink() });
  // ADR-014 D3-1：promptRef 解析（activity 内执行，workflow sandbox 不能做 I/O）。
  // 默认内存模板库 + 平台基线（seed 幂等、懒加载）；多副本共享团队模板时由组合根
  // 覆写 deps.resolvePromptPack（PostgresPromptLibrary + resolvePromptPack）。
  const promptLibrary = new InMemoryPromptLibrary();
  let seeded: Promise<string[]> | undefined;
  const resolvePromptPack = async (
    promptRef: string,
    stageId: string,
  ): Promise<NonNullable<StageContext['promptPack']>> => {
    seeded ??= seedBaselines(promptLibrary);
    await seeded;
    return resolvePromptPackFromLibrary(promptLibrary, promptRef, stageId);
  };
  return {
    toolExecutor: new SidecarHttpClient(),
    gateChain: new GateChainImpl({ artifactStore, observability }),
    hitlOrchestrator: new HITLOrchestratorImpl({ artifactStore, observability }),
    artifactStore,
    observability,
    resolvePromptPack,
  };
}

// ---------------------------------------------------------------------------
// Worker 创建
// ---------------------------------------------------------------------------

export interface CreateWorkerOptions {
  /** 到 Temporal server 的原生连接（真实 server 用 NativeConnection.connect；测试用 TestWorkflowEnvironment.nativeConnection）。 */
  connection: NativeConnection;
  taskQueue: string;
  /** namespace（缺省 'default'，与 client 一致）。 */
  namespace?: string;
  /** Activity 依赖（缺省 defaultActivityDeps()）。 */
  deps?: ActivityDeps;
  /** workflow 文件路径（缺省自动解析：优先 dist/workflows.js，回退 src/workflows.ts）。 */
  workflowsPath?: string;
}

/** 解析 workflow 入口：dist 下为 .js，源码直跑（vitest/tsx）为 .ts。 */
export function resolveWorkflowsPath(baseDir = fileURLToPath(new URL('.', import.meta.url))): string {
  for (const candidate of ['workflows.js', 'workflows.ts']) {
    const p = path.join(baseDir, candidate);
    if (existsSync(p)) return p;
  }
  return path.join(baseDir, 'workflows.js');
}

/**
 * 创建（尚未 run）Temporal Worker：注册 activity + 打包 workflow 代码。
 *
 * ⚠️ SDK 1.23 注意：`Worker.create` **不会自动开始轮询任务** —— 必须调用 `worker.run()`
 * 才会处理 workflow/activity 任务（run() 阻塞直到 shutdown）。
 *   - 生产：`const worker = await createWorker({...}); await worker.run();`
 *   - 测试（TestWorkflowEnvironment）：`const runPromise = worker.run(); ...; await worker.shutdown(); await runPromise;`
 */
export async function createWorker(options: CreateWorkerOptions): Promise<Worker> {
  const deps = options.deps ?? defaultActivityDeps();
  setActivityDeps(deps);
  return Worker.create({
    connection: options.connection,
    namespace: options.namespace,
    taskQueue: options.taskQueue,
    workflowsPath: options.workflowsPath ?? resolveWorkflowsPath(),
    activities: { executeStageActivity },
  });
}
