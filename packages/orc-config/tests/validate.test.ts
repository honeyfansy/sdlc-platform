/**
 * F-1005 流程模板校验：无环 / 依赖合法 / 输入满足性 / 阶段齐备 / 连通性。
 */
import { describe, it, expect } from 'vitest';
import type { FlowTemplate } from '@dlc/contracts';
import { validateFlowTemplate } from '../src/validator.js';
import { canonicalTemplate, dep, node } from './helpers.js';

function check(template: FlowTemplate): { valid: boolean; errors: string[] } {
  return validateFlowTemplate(template);
}

describe('F-1005 合法模板', () => {
  it('平台默认拓扑（含可选 test-strategy、汇合 test-case/test）通过', () => {
    const result = check(canonicalTemplate('team/x', 'v1.0.0', 'draft'));
    expect(result.valid, result.errors.join('; ')).toBe(true);
    expect(result.errors).toHaveLength(0);
  });
});

describe('F-1005 无环', () => {
  it('依赖环被检出', () => {
    const tpl = {
      id: 'team/x', version: 'v1.0.0', name: 't', scope: 'team' as const, status: 'draft' as const,
      nodes: [node('a', 'requirement', [dep('b')]), node('b', 'architecture', [dep('a')])],
    };
    const result = check(tpl);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('依赖环'))).toBe(true);
  });

  it('自环依赖被检出', () => {
    const tpl = {
      id: 'team/x', version: 'v1.0.0', name: 't', scope: 'team' as const, status: 'draft' as const,
      nodes: [node('a', 'requirement', [dep('a')]), node('b', 'architecture', [dep('a')])],
    };
    const result = check(tpl);
    expect(result.errors.some((e) => e.includes('自环'))).toBe(true);
  });
});

describe('F-1005 依赖合法（引用存在）', () => {
  it('依赖未挑选的阶段被检出', () => {
    const tpl = canonicalTemplate('team/x', 'v1.0.0', 'draft');
    tpl.nodes = tpl.nodes.map((n) => (n.stageId === 'test' ? { ...n, dependsOn: [dep('ghost'), ...n.dependsOn] } : n));
    const result = check(tpl);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('ghost'))).toBe(true);
  });
});

describe('F-1005 依赖合法（输入满足性）', () => {
  it('声明的依赖产物类型不在上游产物类型中 → 失败（如依赖 test-strategy 但未选）', () => {
    const tpl = canonicalTemplate('team/x', 'v1.0.0', 'draft');
    // test-case 对 develop 声明需要 req-doc，但 develop 只产 code
    tpl.nodes = tpl.nodes.map((n) =>
      n.stageId === 'test-case'
        ? { ...n, dependsOn: [dep('requirement'), dep('architecture'), dep('develop', { artifactTypes: ['req-doc'] })] }
        : n,
    );
    const result = check(tpl);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('不在上游'))).toBe(true);
    expect(result.errors.some((e) => e.includes('req-doc'))).toBe(true);
  });

  it('optional 依赖以"已裁决"满足，不校验产物类型（test-case 依赖可选 test-strategy 通过）', () => {
    const result = check(canonicalTemplate('team/x', 'v1.0.0', 'draft'));
    expect(result.valid).toBe(true);
  });

  it('必选依赖的上游 mode=skip → 输入无法满足', () => {
    const tpl = canonicalTemplate('team/x', 'v1.0.0', 'draft');
    tpl.nodes = tpl.nodes.map((n) => (n.stageId === 'develop' ? { ...n, mode: 'skip' } : n));
    const result = check(tpl);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('mode=skip'))).toBe(true);
  });
});

describe('F-1005 阶段齐备', () => {
  it('缺必做阶段 test-case → 失败', () => {
    const tpl = canonicalTemplate('team/x', 'v1.0.0', 'draft');
    tpl.nodes = tpl.nodes
      .filter((n) => n.stageId !== 'test-case')
      .map((n) =>
        n.stageId === 'test'
          ? { ...n, dependsOn: n.dependsOn.filter((d) => d.nodeId !== 'test-case') }
          : n,
      );
    const result = check(tpl);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('必做阶段 test-case'))).toBe(true);
    expect(result.errors.some((e) => e.includes('缺失'))).toBe(true);
  });

  it('必做阶段被标记 optional=true → 失败', () => {
    const tpl = canonicalTemplate('team/x', 'v1.0.0', 'draft');
    tpl.nodes = tpl.nodes.map((n) => (n.stageId === 'test-case' ? { ...n, optional: true } : n));
    const result = check(tpl);
    expect(result.errors.some((e) => e.includes('不得标记为 optional'))).toBe(true);
  });

  it('必做阶段 mode=skip → 失败', () => {
    const tpl = canonicalTemplate('team/x', 'v1.0.0', 'draft');
    tpl.nodes = tpl.nodes.map((n) => (n.stageId === 'requirement' ? { ...n, mode: 'skip' } : n));
    const result = check(tpl);
    expect(result.errors.some((e) => e.includes('不得静态跳过'))).toBe(true);
  });

  it('多个起点 → 失败', () => {
    const tpl = canonicalTemplate('team/x', 'v1.0.0', 'draft');
    tpl.nodes = [...tpl.nodes, node('cicd', 'cicd')]; // cicd 无入边 → 第二个起点
    const result = check(tpl);
    expect(result.errors.some((e) => e.includes('多个起点'))).toBe(true);
  });

  it('无起点（全环）→ 失败', () => {
    const tpl = {
      id: 'team/x', version: 'v1.0.0', name: 't', scope: 'team' as const, status: 'draft' as const,
      nodes: [node('a', 'requirement', [dep('b')]), node('b', 'architecture', [dep('a')])],
    };
    const result = check(tpl);
    expect(result.errors.some((e) => e.includes('没有起点'))).toBe(true);
  });

  it('无终点 → 失败', () => {
    const tpl = {
      id: 'team/x', version: 'v1.0.0', name: 't', scope: 'team' as const, status: 'draft' as const,
      nodes: [node('a', 'requirement', [dep('b')]), node('b', 'architecture', [dep('a')])],
    };
    const result = check(tpl);
    expect(result.errors.some((e) => e.includes('没有终点'))).toBe(true);
  });

  it('节点配置齐备：空 promptRef / 非法 L3 mode 被检出', () => {
    const tpl = canonicalTemplate('team/x', 'v1.0.0', 'draft');
    tpl.nodes = tpl.nodes.map((n) =>
      n.stageId === 'develop'
        ? {
            ...n,
            config: {
              promptRef: '',
              gates: { l3: { evaluatorRef: 'e', mode: 'block' as unknown as 'shadow' } },
            },
          }
        : n,
    );
    const result = check(tpl);
    expect(result.errors.some((e) => e.includes('promptRef 为空'))).toBe(true);
    // mode 合法时不得误报非法
    expect(result.errors.some((e) => e.includes('L3 mode 非法'))).toBe(false);

    const badMode = canonicalTemplate('team/x', 'v1.0.0', 'draft');
    badMode.nodes = badMode.nodes.map((n) =>
      n.stageId === 'develop'
        ? { ...n, config: { gates: { l3: { evaluatorRef: 'e', mode: 'xxx' as unknown as 'shadow' } } } }
        : n,
    );
    const result2 = check(badMode);
    expect(result2.errors.some((e) => e.includes('L3 mode 非法'))).toBe(true);
  });
});

describe('F-1005 连通性', () => {
  it('孤立/断连节点从起点不可达 → 失败', () => {
    const tpl = canonicalTemplate('team/x', 'v1.0.0', 'draft');
    tpl.nodes = [
      ...tpl.nodes,
      node('x', 'requirement', [dep('y')]),
      node('y', 'architecture', [dep('x')]), // x↔y 独立环，与主流程断连
    ];
    const result = check(tpl);
    expect(result.errors.some((e) => e.includes('不可达'))).toBe(true);
  });

  it('空模板（无节点）→ 失败', () => {
    const result = check({ id: 'team/x', version: 'v1.0.0', name: 't', scope: 'team', status: 'draft', nodes: [] });
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('stageId 重复 → 失败', () => {
    const tpl = canonicalTemplate('team/x', 'v1.0.0', 'draft');
    tpl.nodes = [...tpl.nodes, node('develop', 'develop', [dep('architecture')])];
    const result = check(tpl);
    expect(result.errors.some((e) => e.includes('stageId 重复'))).toBe(true);
  });
});
