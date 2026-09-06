/**
 * FlowTemplateInterpreter 单测：Kahn 拓扑排序 + 环检测 + readiness 门（all/any/optional）。
 */
import { describe, expect, it } from 'vitest';
import type { StageNode, StageState } from '@dlc/contracts';
import {
  FlowTemplateInterpreter,
  buildExecutionPlan,
  isStageReady,
} from '../src/template-interpreter.js';
import { TemplateCycleError, TemplateValidationError } from '../src/errors.js';
import { DEFAULT_TEMPLATE } from '../src/default-template.js';

function node(
  stageId: string,
  dependsOn: StageNode['dependsOn'] = [],
  mode?: StageNode['mode'],
): StageNode {
  return {
    stageId,
    libraryRef: stageId as StageNode['libraryRef'],
    // waitFor 契约必填；测试简写默认 all
    dependsOn: dependsOn.map((d) => ({ waitFor: 'all', ...d })),
    mode,
  };
}

function state(status: StageState['status'], mode: StageState['mode'] = 'ai'): StageState {
  return { status, mode, artifacts: [], updatedAt: '2026-01-01T00:00:00.000Z' };
}

const interpreter = new FlowTemplateInterpreter();

describe('buildExecutionPlan（Kahn 拓扑排序 + 环检测）', () => {
  it('线性链：产出合法拓扑序，入口=首节点', () => {
    const plan = buildExecutionPlan({
      id: 't',
      version: 'v1',
      nodes: [node('a'), node('b', [{ nodeId: 'a' }]), node('c', [{ nodeId: 'b' }])],
    });
    expect(plan.orderedStageIds).toEqual(['a', 'b', 'c']);
    expect(plan.entryStageIds).toEqual(['a']);
    expect(plan.terminalStageIds).toEqual(['c']);
  });

  it('DAG（默认模板）：依赖必先于被依赖者；入口唯一', () => {
    const plan = buildExecutionPlan(DEFAULT_TEMPLATE);
    const index = new Map(plan.orderedStageIds.map((id, i) => [id, i]));
    for (const n of DEFAULT_TEMPLATE.nodes) {
      for (const dep of n.dependsOn ?? []) {
        expect(index.get(dep.nodeId)).toBeLessThan(index.get(n.stageId) ?? -1);
      }
    }
    expect(plan.entryStageIds).toEqual(['prepare']);
    // 默认模板终点（出边为 0）= document（cicd 已并入 develop/test，不再作为独立扩展点）
    expect(plan.terminalStageIds).toEqual(['document']);
    expect(plan.orderedStageIds).toHaveLength(DEFAULT_TEMPLATE.nodes.length);
  });

  it('小循环（缺口⑦）：默认模板 develop→code-review→test 拓扑 + code-review/test 均 rejectToStepKey=develop', () => {
    const plan = buildExecutionPlan(DEFAULT_TEMPLATE);
    const index = new Map(plan.orderedStageIds.map((id, i) => [id, i]));
    const cr = plan.nodes.get('code-review');
    const test = plan.nodes.get('test');

    // code-review 存在且挂在 develop 之后（依赖 develop），test 依赖 code-review（而非直接依赖 develop）
    expect(cr).toBeDefined();
    expect(cr?.dependsOn).toEqual([{ nodeId: 'develop', waitFor: 'all' }]);
    expect(cr?.optional).toBe(false);
    expect(cr?.mode).toBe('ai');
    expect(test?.dependsOn.map((d) => d.nodeId)).toEqual(['code-review', 'test-case']);
    // 拓扑序：develop 先于 code-review 先于 test
    expect(index.get('develop')).toBeLessThan(index.get('code-review') ?? -1);
    expect(index.get('code-review')).toBeLessThan(index.get('test') ?? -1);

    // 失败打回（缺口⑦）：code-review 不过 / 测试不过均打回 develop（StageNode 顶层 rejectToStepKey）
    expect(cr?.rejectToStepKey).toBe('develop');
    expect(test?.rejectToStepKey).toBe('develop');
  });

  it('ADR-002：默认模板 test-case 显式挂 test-case-review 阻断式 human-gate（模板层 config.humanGate；Temporal 生产路径仅透传节点 config，阶段库 defaultHumanGate 不生效）', () => {
    const plan = buildExecutionPlan(DEFAULT_TEMPLATE);
    const tc = plan.nodes.get('test-case');
    expect(tc?.config?.humanGate).toEqual({
      enabled: true,
      blocking: true,
      nodes: ['test-case-review'],
    });
  });

  it('确定性：相同输入两次排序结果一致', () => {
    const a = buildExecutionPlan(DEFAULT_TEMPLATE);
    const b = buildExecutionPlan(DEFAULT_TEMPLATE);
    expect(a.orderedStageIds).toEqual(b.orderedStageIds);
  });

  it('环检测：双向环抛 TemplateCycleError', () => {
    const cyclic = {
      id: 't',
      version: 'v1',
      nodes: [node('requirement', [{ nodeId: 'architecture' }]), node('architecture', [{ nodeId: 'requirement' }])],
    };
    expect(() => buildExecutionPlan(cyclic)).toThrow(TemplateCycleError);
  });

  it('自环检测：节点依赖自身抛 TemplateCycleError', () => {
    const selfLoop = {
      id: 't',
      version: 'v1',
      nodes: [node('a', [{ nodeId: 'a' }])],
    };
    expect(() => buildExecutionPlan(selfLoop)).toThrow(TemplateCycleError);
  });

  it('依赖引用缺失（F-1005 #2）：抛 TemplateValidationError', () => {
    const bad = {
      id: 't',
      version: 'v1',
      nodes: [node('a'), node('b', [{ nodeId: 'ghost' }])],
    };
    expect(() => buildExecutionPlan(bad)).toThrow(TemplateValidationError);
  });

  it('重复 stageId：抛 TemplateValidationError', () => {
    const dup = { id: 't', version: 'v1', nodes: [node('a'), node('a')] };
    expect(() => buildExecutionPlan(dup)).toThrow(TemplateValidationError);
  });
});

describe('isStageReady（readiness 门）', () => {
  const nodes = new Map<string, StageNode>([
    ['develop', node('develop', [{ nodeId: 'architecture' }])],
    ['test', node('test', [{ nodeId: 'develop' }, { nodeId: 'test-case' }])],
    [
      'test-case',
      node('test-case', [
        { nodeId: 'requirement' },
        { nodeId: 'architecture' },
        { nodeId: 'test-strategy', waitFor: 'any', optional: true },
      ]),
    ],
    ['entry', node('entry')],
    ['hard-dep', node('hard-dep', [{ nodeId: 'optional-up' }])],
    ['soft-dep', node('soft-dep', [{ nodeId: 'optional-up', optional: true }])],
    ['any-dep', node('any-dep', [{ nodeId: 'u1', waitFor: 'any' }, { nodeId: 'u2', waitFor: 'any' }])],
  ]);

  const gate = (stageId: string, states: Record<string, StageState>) =>
    isStageReady({ stageId, states, nodes });

  it('无依赖入口阶段恒 ready', () => {
    expect(gate('entry', {}).ready).toBe(true);
  });

  it('all：全部上游 done 才 ready', () => {
    expect(
      gate('develop', { architecture: state('pending') }).ready,
    ).toBe(false);
    expect(gate('develop', { architecture: state('done') }).ready).toBe(true);
  });

  it('all：任一上游未完成 → 不 ready（test 需 develop 与 test-case 齐备）', () => {
    const partial = { develop: state('done'), 'test-case': state('in-progress') };
    expect(gate('test', partial).ready).toBe(false);
    expect(
      gate('test', { develop: state('done'), 'test-case': state('done') }).ready,
    ).toBe(true);
  });

  it('optional 上游 skipped → 满足（已裁决=显式跳过）；非 optional skipped → 不满足', () => {
    const skipped = { 'optional-up': state('skipped') };
    expect(gate('hard-dep', skipped).ready).toBe(false);
    expect(gate('soft-dep', skipped).ready).toBe(true);
  });

  it('waitFor:any：任一上游 done 即 ready，全未完成不 ready', () => {
    expect(gate('any-dep', { u1: state('pending'), u2: state('pending') }).ready).toBe(false);
    expect(gate('any-dep', { u1: state('done'), u2: state('pending') }).ready).toBe(true);
    expect(gate('any-dep', { u1: state('pending'), u2: state('done') }).ready).toBe(true);
  });

  it('needs-review 上游不满足（待人工裁决 ≠ 已裁决）', () => {
    expect(gate('develop', { architecture: state('needs-review') }).ready).toBe(false);
  });

  it('failed/blocked 上游不满足', () => {
    expect(gate('develop', { architecture: state('failed') }).ready).toBe(false);
    expect(gate('develop', { architecture: state('blocked') }).ready).toBe(false);
  });

  it('默认模板汇合点：test-case 在 test-strategy skipped 时仍 ready（any+optional 已裁决）', () => {
    const states: Record<string, StageState> = {
      requirement: state('done'),
      architecture: state('done'),
      'test-strategy': state('skipped'),
    };
    const plan = interpreter.buildPlan(DEFAULT_TEMPLATE);
    expect(interpreter.isReady({ stageId: 'test-case', states, nodes: plan.nodes }).ready).toBe(true);
  });

  it('readiness 不满足时给出原因', () => {
    const verdict = gate('develop', { architecture: state('pending') });
    expect(verdict.ready).toBe(false);
    expect(verdict.reasons.length).toBeGreaterThan(0);
  });
});
