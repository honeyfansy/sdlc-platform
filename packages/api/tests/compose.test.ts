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
import {
  FlowEngineImpl,
  InMemoryValidationHistory,
  PostgresValidationHistory,
} from '@dlc/orc-flow';
import { InMemoryQualityArchive, PostgresQualityArchive } from '@dlc/quality-archive';
import { InMemoryPromptLibrary, PostgresPromptLibrary } from '@dlc/prompt-library';
import {
  InMemoryKnowledgeLibrary,
  PostgresKnowledgeLibrary,
} from '@dlc/knowledge-base';
import {
  assemble,
  buildApp,
  MOCK_SUCCESS_RESULT,
  MockToolExecutor,
  SidecarHttpClient,
  stageStatusToHttp,
} from '../src/index.js';
import { failedResult, gateBlockedResult } from './helpers.js';

const CTX: StageContext = { projectId: 'p', stageId: 'requirement', stageInputs: [], traceId: 't' };
const CFG: StageConfig = { templateRef: { id: 't', version: 'v1' }, gates: [] };

/** Phase 1 去内存化接线测试用的真实 Postgres（dlc_test，与各包 postgres-*.test.ts 一致）。 */
const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://dlc:dlc-dev-password@127.0.0.1:5432/dlc_test';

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
    const tool = new MockToolExecutor({ develop: failedResult('develop'), test: gateBlockedResult('test') });
    expect((await tool.executeStage(CTX, CFG)).status).toBe('SUCCESS');
    expect((await tool.executeStage({ ...CTX, stageId: 'develop' }, CFG)).status).toBe('FAILED');
    expect((await tool.executeStage({ ...CTX, stageId: 'test' }, CFG)).status).toBe('GATE_BLOCKED');
    expect((await tool.executeStage({ ...CTX, stageId: 'document' }, CFG)).status).toBe('SUCCESS');
  });
});

describe('A2 用户数据源 bootstrap（种子用户）', () => {
  it('空库启动预置默认管理员 + 演示用户（本地账号，可登录）', async () => {
    const runtime = await assemble();
    const users = await runtime.org.users.list();
    const names = users.map((u) => u.username);
    expect(names).toContain('admin');
    // 演示用户（避开测试用名 zhangsan/lisi/wangwu）
    expect(names).toContain('demo.pm');
    expect(names).toContain('demo.arch');
    expect(names).toContain('demo.dev');
    expect(names).toContain('demo.qa');
    const admin = users.find((u) => u.username === 'admin')!;
    expect(admin.authSource).toBe('local');
    expect(admin.status).toBe('active');
    expect(admin.passwordHash).toBeDefined();

    // 种子账号可走本地登录（验证 hashPassword 可用）
    const app = await buildApp(runtime);
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: 'admin123' },
    });
    expect(login.statusCode).toBe(200);
    const loginBody = login.json() as { user: { username: string }; token: string };
    expect(loginBody.user.username).toBe('admin');
    expect(loginBody.token).toBeTruthy();
  });
});

describe('assemble 去内存化（Phase 1：databaseUrl 存在时切 Postgres 仓储）', () => {
  it('databaseUrl 传入 → qualityArchive/promptLibrary/knowledgeLibrary/validationHistory 均为 Postgres 实现', async () => {
    const runtime = await assemble({ databaseUrl: TEST_DATABASE_URL });
    expect(runtime.qualityArchive).toBeInstanceOf(PostgresQualityArchive);
    expect(runtime.promptLibrary).toBeInstanceOf(PostgresPromptLibrary);
    expect(runtime.knowledgeLibrary).toBeInstanceOf(PostgresKnowledgeLibrary);
    expect(runtime.validationHistory).toBeInstanceOf(PostgresValidationHistory);
  });

  it('无 databaseUrl（测试/内存模式）→ 仍为 InMemory 实现（向后兼容）', async () => {
    const runtime = await assemble();
    expect(runtime.qualityArchive).toBeInstanceOf(InMemoryQualityArchive);
    expect(runtime.promptLibrary).toBeInstanceOf(InMemoryPromptLibrary);
    expect(runtime.knowledgeLibrary).toBeInstanceOf(InMemoryKnowledgeLibrary);
    expect(runtime.validationHistory).toBeInstanceOf(InMemoryValidationHistory);
  });
});

describe('B3 hook 注入（InMemoryHookRuntime）', () => {
  it('assemble 注入 hookRuntime：预置 gate:l1/l2/l3 + lint + coverage + pre:upstream', async () => {
    const runtime = await assemble();
    const ids = runtime.hookRuntime.list().map((h) => h.id).sort();
    expect(ids).toEqual([
      'coverage:floor-80',
      'gate:l1',
      'gate:l2',
      'gate:l3',
      'lint:no-console',
      'pre:upstream-artifacts',
    ]);
  });

  it('pre:upstream-artifacts：空上游产物 → 阻断（HOOK_PRE_BLOCKED 语义）', async () => {
    const runtime = await assemble();
    const res = await runtime.hookRuntime.runHooks('pre', 'develop', { artifacts: [] });
    expect(res.ok).toBe(false);
    expect(res.violations.some((v) => v.includes('pre:upstream-artifacts'))).toBe(true);
  });

  it('post 门禁：缺 metaHeader + 覆盖率不足 → 阻断（多违规汇总）', async () => {
    const runtime = await assemble();
    const res = await runtime.hookRuntime.runHooks('post', 'develop', {
      artifacts: ['coverage: 62%'],
    });
    expect(res.ok).toBe(false);
    expect(res.violations.some((v) => v.includes('coverage:floor-80'))).toBe(true);
    expect(res.violations.some((v) => v.includes('gate:l1'))).toBe(true); // 缺 type/stage/... 元信息头
  });

  it('post 门禁：干净产物（元信息头 + git 声明 + 覆盖率≥80 + 无 console）→ 放行', async () => {
    const runtime = await assemble();
    const clean = [
      [
        'type: code',
        'stage: develop',
        'generated_at: 2026-01-01T00:00:00.000Z',
        'contractVersion: 1.0.0',
        'repo: git@github.com:acme/flight.git',
        'branch: main',
        'architecture-schema: {"projectId":"p1","repo":"git@github.com:acme/flight.git","branch":"main"}',
        'coverage: 92%',
      ].join('\n'),
    ];
    const res = await runtime.hookRuntime.runHooks('post', 'develop', { artifacts: clean });
    expect(res.ok).toBe(true);
    expect(res.violations).toEqual([]);
  });

  it('runHooks 只执行对应 phase 的 hook（pre 不跑 post 门禁）', async () => {
    const runtime = await assemble();
    // pre phase：只有 pre:upstream-artifacts 注册；干净产物 → 放行
    const pre = await runtime.hookRuntime.runHooks('pre', 'develop', { artifacts: ['upstream@v1'] });
    expect(pre.ok).toBe(true);
    // 但同一产物走 post → coverage/gate 门禁仍会拦（覆盖率为 0 数据缺失场景不在此验证）
    const post = await runtime.hookRuntime.runHooks('post', 'develop', { artifacts: ['upstream@v1'] });
    expect(post.ok).toBe(false);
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
    const app = await buildApp(runtime);
    const res = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, service: '@dlc/api' });
  });
});
