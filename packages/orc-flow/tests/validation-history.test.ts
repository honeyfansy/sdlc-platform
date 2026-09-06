/**
 * 缺口⑤ 校验历史测试：
 * - InMemoryValidationHistory：append（append-only 副本隔离）/ get / listByProject /
 *   listByStage（新→旧，同时间戳按写入序倒序）。
 * - FlowEngineImpl 接线：门禁 block 点 / 门禁 pass + flag 点 / transitionStage post hook
 *   block + pass 点 append ValidationRecord（outcome / violations / decidedBy / traceId）；
 *   append 失败不阻断主流程（旁路，与 audit() 同风格）。
 */
import { describe, expect, it, vi } from 'vitest';
import type { FlowTemplate } from '@dlc/contracts';
import { createHarness, type Harness } from './mocks.js';
import {
  InMemoryValidationHistory,
  type ValidationHistory,
  type ValidationRecord,
} from '../src/validation-history.js';

const PROJECT = 'vh-001';

/**
 * ADR-002（commit 021ad62）：默认模板 test-case 配阻断式 human-gate
 * （config.humanGate = { enabled, blocking, nodes:['test-case-review'] }）——
 * SUCCESS 也先落 needs-review。approve 收口 done 后 test/document 才继续流转。
 */
function approveTestCase(h: Harness, requestId: string): Promise<void> {
  return h.engine.submitDecision({
    requestId,
    projectId: PROJECT,
    stageId: 'test-case',
    decision: {
      decision: 'approve',
      reviewer: 'u1',
      timestamp: '2026-01-01T00:00:00.000Z',
    },
  });
}

function rec(partial: Partial<ValidationRecord> & { id: string }): ValidationRecord {
  return {
    projectId: PROJECT,
    stageId: 'requirement',
    traceId: 'a'.repeat(32),
    outcome: 'pass',
    violations: [],
    decidedBy: 'l1',
    timestamp: '2026-01-01T00:00:00.000Z',
    ...partial,
  };
}

describe('InMemoryValidationHistory（append-only 校验历史）', () => {
  it('append + get + listByProject / listByStage（新→旧）', async () => {
    const history = new InMemoryValidationHistory();
    await history.append(
      rec({ id: 'r1', outcome: 'block', violations: ['v1'], timestamp: '2026-01-01T00:00:01.000Z' }),
    );
    await history.append(
      rec({ id: 'r2', outcome: 'pass', timestamp: '2026-01-01T00:00:02.000Z' }),
    );
    await history.append(
      rec({ id: 'r3', projectId: 'vh-other', timestamp: '2026-01-01T00:00:03.000Z' }),
    );

    expect((await history.get('r1'))?.outcome).toBe('block');
    expect(await history.get('nope')).toBeUndefined();

    // listByProject：新→旧（r2 比 r1 新）
    const byProject = await history.listByProject(PROJECT);
    expect(byProject.map((r) => r.id)).toEqual(['r2', 'r1']);

    // listByStage：精确过滤
    const byStage = await history.listByStage(PROJECT, 'requirement');
    expect(byStage.map((r) => r.id)).toEqual(['r2', 'r1']);
    expect(await history.listByStage(PROJECT, 'architecture')).toEqual([]);
  });

  it('同时间戳按写入序倒序（后写入的更新，新→旧语义）', async () => {
    const history = new InMemoryValidationHistory();
    const ts = '2026-01-01T00:00:00.000Z';
    await history.append(rec({ id: 'r1', timestamp: ts }));
    await history.append(rec({ id: 'r2', timestamp: ts }));
    await history.append(rec({ id: 'r3', timestamp: ts }));
    expect((await history.listByProject(PROJECT)).map((r) => r.id)).toEqual(['r3', 'r2', 'r1']);
  });

  it('append-only 副本隔离：改动返回的记录/违规数组不影响存储', async () => {
    const history = new InMemoryValidationHistory();
    await history.append(rec({ id: 'r1', violations: ['v1'] }));
    const got = await history.get('r1');
    got!.violations.push('hack');
    got!.outcome = 'block';
    const again = await history.get('r1');
    expect(again!.violations).toEqual(['v1']);
    expect(again!.outcome).toBe('pass');
  });
});

describe('FlowEngineImpl 校验历史接线（缺口⑤）', () => {
  it('门禁 block 点：outcome=block + violations + decidedBy + traceId/artifactVersion', async () => {
    const h = createHarness();
    h.gate.decisions.set(`${PROJECT}:test`, 'block');
    await h.engine.start({ projectId: PROJECT });
    // test 依赖 test-case（阻断式 human-gate）：test-case 落 needs-review 时 test 尚未跑，
    // 门禁 block 决策还没机会生效。先 approve 收口 test-case，test 才执行并撞上门禁 block。
    await approveTestCase(h, 'vh-tc-approve-block');

    expect(h.engine.getPipeline(PROJECT).stages.test?.status).toBe('blocked');
    const records = await h.validationHistory.listByStage(PROJECT, 'test');
    const block = records.find((r) => r.outcome === 'block');
    expect(block).toBeDefined();
    expect(block!.projectId).toBe(PROJECT);
    expect(block!.stageId).toBe('test');
    expect(block!.decidedBy).toBe('l2');
    expect(block!.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(block!.id).toMatch(/^vh-\d+$/);
    expect(block!.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // 门禁拦截的产物引用：block 时 result.artifacts 存在（mock SUCCESS 带产物）
    expect(block!.artifactVersion).toBeDefined();
  });

  it('门禁 pass 点：每个成功阶段都 append outcome=pass（含 artifactVersion）', async () => {
    const h = createHarness();
    await h.engine.start({ projectId: PROJECT });

    const records = await h.validationHistory.listByProject(PROJECT);
    expect(records.length).toBeGreaterThan(0);
    expect(records.every((r) => r.outcome === 'pass')).toBe(true);
    expect(records.every((r) => r.decidedBy !== '')).toBe(true);
    // 成功记录携带产物版本（storeArtifacts 后取 head 版本）
    expect(records.some((r) => r.artifactVersion !== undefined)).toBe(true);
  });

  it('门禁 pass 点：decision=flag → outcome=flag（标记风险但放行 done）', async () => {
    const h = createHarness();
    h.gate.decisions.set(`${PROJECT}:develop`, 'flag');
    await h.engine.start({ projectId: PROJECT });

    expect(h.engine.getPipeline(PROJECT).stages.develop?.status).toBe('done');
    const devRecords = await h.validationHistory.listByStage(PROJECT, 'develop');
    expect(devRecords.some((r) => r.outcome === 'flag')).toBe(true);
  });

  it('transitionStage post hook 点：不 ok → outcome=block（decidedBy=hook + violations）；ok → outcome=pass', async () => {
    const TPL: FlowTemplate = {
      id: 'dlc/vh-manual',
      version: 'v1.0.0',
      name: 'vh manual 测试',
      scope: 'team',
      status: 'active',
      nodes: [
        {
          stageId: 'requirement',
          libraryRef: 'requirement',
          dependsOn: [],
          optional: false,
          mode: 'manual',
          config: { postHooks: ['validate:req-doc'] },
        },
      ],
    };
    // 不 ok：transitionStage → post hook 自检失败 → blocked + 记录 block
    {
      const h = createHarness({ resolveTemplate: async () => TPL, gateManualStages: true });
      h.config.templates.set('dlc/vh-manual@v1.0.0', TPL);
      h.hooks.results.set('post:requirement', {
        ok: false,
        violations: ['validate:req-doc: 缺少验收标准'],
      });
      await h.engine.start({ projectId: PROJECT });
      await h.engine.transitionStage({
        requestId: 'e'.repeat(32),
        projectId: PROJECT,
        stageId: 'requirement',
      });

      expect(h.engine.getPipeline(PROJECT).stages.requirement?.status).toBe('blocked');
      const block = await h.validationHistory.listByStage(PROJECT, 'requirement');
      expect(block[0]?.outcome).toBe('block');
      expect(block[0]?.decidedBy).toBe('hook');
      expect(block[0]?.violations).toEqual(['validate:req-doc: 缺少验收标准']);
    }
    // ok：transitionStage → post hook 放行 → done + 记录 pass
    {
      const h = createHarness({ resolveTemplate: async () => TPL, gateManualStages: true });
      h.config.templates.set('dlc/vh-manual@v1.0.0', TPL);
      await h.engine.start({ projectId: PROJECT });
      await h.engine.transitionStage({
        requestId: 'f'.repeat(32),
        projectId: PROJECT,
        stageId: 'requirement',
      });

      expect(h.engine.getPipeline(PROJECT).stages.requirement?.status).toBe('done');
      const pass = await h.validationHistory.listByStage(PROJECT, 'requirement');
      expect(pass[0]?.outcome).toBe('pass');
      expect(pass[0]?.decidedBy).toBe('hook');
    }
  });

  it('校验历史 append 失败不阻断主流程（旁路，与 audit() 同风格）', async () => {
    const failing: ValidationHistory = {
      append: async () => {
        throw new Error('vh unavailable');
      },
      get: async () => undefined,
      listByProject: async () => [],
      listByStage: async () => [],
    };
    const h = createHarness({ validationHistory: failing });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // 全 DAG 跑到 done：每次校验历史 append 都抛，但状态转移/调度不受影响
      await h.engine.start({ projectId: PROJECT });
      // test-case 走阻断式 human-gate（ADR-002/commit 021ad62）：append 故障也不影响
      // 人工 approve 收口 —— 收口本身不写校验历史（非门禁点），approve 后 test/document
      // 继续跑到 done（它们的 pass 记录 append 照样抛但被旁路吞掉）。
      await approveTestCase(h, 'vh-tc-approve-bypass');
      const pipeline = h.engine.getPipeline(PROJECT);
      for (const [stageId, state] of Object.entries(pipeline.stages)) {
        expect(state.status, `${stageId} 应 done`).toBe('done');
      }
      // 校验历史故障确实被响亮记日志（至少一次）
      expect(spy.mock.calls.length).toBeGreaterThan(0);
    } finally {
      spy.mockRestore();
    }
  });
});
