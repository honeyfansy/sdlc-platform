/**
 * @dlc/api 组合根测试：assemble() 装配 + MockToolExecutor + AT-6 映射。
 *
 * 覆盖：
 *  - assemble 返回 4 个注入服务（flowEngine 为 FlowEngineImpl 具体类，可调 getPipeline/isRunning）；
 *  - 真实接线跑通：start → prepare 阶段进入 needs-review（阶段库默认人工把关 enabled），
 *    证明 gateChain/hitlOrchestrator/artifactStore/configService/observability 全部注入生效；
 *  - MockToolExecutor 确定性（缺省 SUCCESS 零指标 / stageResults 覆盖 / health）；
 *  - stageStatusToHttp：四业务状态 + StageState 七态一律 200，未知状态抛 RangeError。
 */
import { describe, expect, it } from 'vitest';
import type { StageConfig, StageContext } from '@dlc/contracts';
import { FlowEngineImpl } from '@dlc/orc-flow';
import {
  assemble,
  buildApp,
  MOCK_SUCCESS_RESULT,
  MockToolExecutor,
  SidecarHttpClient,
  stageStatusToHttp,
} from '../src/index.js';
import { failedResult, gateBlockedResult } from './helpers.js';

const CTX: StageContext = { projectId: 'p', stageId: 'req', stageInputs: [], traceId: 't' };
const CFG: StageConfig = { templateRef: { id: 't', version: 'v1' }, gates: [] };

describe('assemble 组合根装配', () => {
  it('返回 flowEngine/artifactStore/configService/observability/toolExecutor', async () => {
    const runtime = await assemble();
    expect(runtime.flowEngine).toBeInstanceOf(FlowEngineImpl);
    expect(runtime.artifactStore).toBeDefined();
    expect(runtime.configService).toBeDefined();
    expect(runtime.observability).toBeDefined();
    expect(runtime.toolExecutor).toBeInstanceOf(MockToolExecutor);
  });

  it('真实接线跑通：start 后 prepare 进入 needs-review（阶段库默认人工把关 enabled）', async () => {
    const runtime = await assemble();
    const result = await runtime.flowEngine.start({ projectId: 'p1' });
    expect(result).toEqual({ workflowId: 'dlc:p1', alreadyRunning: false });
    expect(runtime.flowEngine.isRunning('p1')).toBe(true);
    const pipeline = runtime.flowEngine.getPipeline('p1');
    expect(pipeline.projectId).toBe('p1');
    // 阶段库默认 humanGate.enabled=true → SUCCESS 后挂起人工确认（HITL 接线生效）
    expect(pipeline.stages['prepare']?.status).toBe('needs-review');
  });

  it('namespace/now 可注入', async () => {
    const now = () => '2026-01-01T00:00:00.000Z';
    const runtime = await assemble({ namespace: 'acme', now });
    const result = await runtime.flowEngine.start({ projectId: 'p2' });
    expect(result.workflowId).toBe('acme:p2');
  });
});

describe('assemble 边车接线（M-TOOL-01 SidecarHttpClient）', () => {
  it('assemble({sidecarBaseUrl}) → toolExecutor 为 SidecarHttpClient（真实边车 HTTP 执行体）', async () => {
    const runtime = await assemble({ sidecarBaseUrl: 'http://localhost:8000' });
    expect(runtime.toolExecutor).toBeInstanceOf(SidecarHttpClient);
  });

  it('assemble() 缺省仍为 MockToolExecutor；显式 toolExecutor 优先于 sidecarBaseUrl', async () => {
    const runtime = await assemble();
    expect(runtime.toolExecutor).toBeInstanceOf(MockToolExecutor);

    const custom = new MockToolExecutor();
    const withBoth = await assemble({ sidecarBaseUrl: 'http://localhost:8000', toolExecutor: custom });
    expect(withBoth.toolExecutor).toBe(custom);
  });
});

describe('MockToolExecutor', () => {
  it('缺省 executeStage 返回确定性 SUCCESS（零指标，无产物）', async () => {
    const tool = new MockToolExecutor();
    const result = await tool.executeStage(CTX, CFG);
    expect(result).toEqual(MOCK_SUCCESS_RESULT);
    expect(await tool.health()).toEqual({ ok: true, modelTemplate: 'mock' });
  });

  it('stageResults 覆盖按 stageId 生效（FAILED/GATE_BLOCKED/NEEDS_REVIEW）', async () => {
    const tool = new MockToolExecutor({ dev: failedResult('dev'), test: gateBlockedResult('test') });
    expect((await tool.executeStage(CTX, CFG)).status).toBe('SUCCESS');
    expect((await tool.executeStage({ ...CTX, stageId: 'dev' }, CFG)).status).toBe('FAILED');
    expect((await tool.executeStage({ ...CTX, stageId: 'test' }, CFG)).status).toBe('GATE_BLOCKED');
    expect((await tool.executeStage({ ...CTX, stageId: 'doc' }, CFG)).status).toBe('SUCCESS');
  });
});

describe('stageStatusToHttp（AT-6：业务状态一律 200）', () => {
  it('StageResult.status 四值 → 200', () => {
    for (const status of ['SUCCESS', 'FAILED', 'GATE_BLOCKED', 'NEEDS_REVIEW']) {
      expect(stageStatusToHttp(status)).toBe(200);
    }
  });

  it('StageState.status 七态 → 200', () => {
    for (const status of ['pending', 'in-progress', 'needs-review', 'done', 'blocked', 'failed', 'skipped']) {
      expect(stageStatusToHttp(status)).toBe(200);
    }
  });

  it('未知状态 → RangeError（防御契约枚举被改）', () => {
    expect(() => stageStatusToHttp('NOPE')).toThrow(RangeError);
  });
});

describe('buildApp 可构建（健康检查冒烟）', () => {
  it('health 路由 200', async () => {
    const runtime = await assemble();
    const app = buildApp(runtime);
    const res = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, service: '@dlc/api' });
  });
});
