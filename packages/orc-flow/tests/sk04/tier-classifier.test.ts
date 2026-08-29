/**
 * 档位分类器单测：Q1→Q3 决策树 + 排他硬规则（SK-04 §1.3）。
 * 覆盖：E2E/API/集成/单元四档判定、E2E 排他（单接口调用/单服务逻辑/单模块交互）、
 * API 排他（跨接口完整业务流升 E2E、断言内部行为非契约级）、集成排他（单服务逻辑→单元）、
 * 单元排他（接口契约→非单元）、描述文本启发式路径、确定性（一场景一档）。
 */
import { describe, expect, it } from 'vitest';
import {
  classifyScenarioDescription,
  classifyTier,
  extractFactsFromText,
} from '../../src/sk04/tier-classifier.js';
import type { CandidateScenario, ScenarioFacts, Tier } from '../../src/sk04/types.js';

/** 直接构造候选场景（facts 自定义，测试排他规则用）。 */
function customScenario(id: string, facts: ScenarioFacts): CandidateScenario {
  return { id, description: `描述 ${id}`, reqIds: [`REQ-${id}`], facts };
}

/** 以某档位标准事实为基底做局部覆写。 */
function baseFacts(overrides: Partial<ScenarioFacts> = {}): ScenarioFacts {
  return {
    fullBusinessGoal: false,
    hasEntryAndExit: false,
    crossesSystemBoundary: false,
    spansServiceLink: false,
    singleInterfaceCall: false,
    singleInterfaceContract: false,
    assertsOnContractFields: false,
    crossInterfaceFullFlow: false,
    assertsInternalBehavior: false,
    crossModuleInteraction: false,
    singleServiceInternalLogic: false,
    ...overrides,
  };
}

describe('SK-04 档位分类器：Q1→Q3 决策树', () => {
  it('Q1：覆盖完整业务目标（入口+出口+跨边界）→ E2E', () => {
    const verdict = classifyTier(
      customScenario('S1', baseFacts({ fullBusinessGoal: true, hasEntryAndExit: true, crossesSystemBoundary: true })),
    );
    expect(verdict.tier).toBe('e2e');
    expect(verdict.scenarioId).toBe('S1');
    expect(verdict.reason).toContain('Q1');
  });

  it('Q2：单个接口契约 + 断言基于契约字段 → API 契约', () => {
    const verdict = classifyTier(
      customScenario('S2', baseFacts({ singleInterfaceContract: true, assertsOnContractFields: true })),
    );
    expect(verdict.tier).toBe('api-contract');
    expect(verdict.reason).toContain('Q2');
  });

  it('Q3：跨 ≥2 模块/服务交互（非完整旅程）→ 集成', () => {
    const verdict = classifyTier(
      customScenario('S3', baseFacts({ crossModuleInteraction: true })),
    );
    expect(verdict.tier).toBe('integration');
    expect(verdict.reason).toContain('Q3');
  });

  it('Q3 否：单服务内部逻辑（函数/分支/边界）→ 单元', () => {
    const verdict = classifyTier(
      customScenario('S4', baseFacts({ singleServiceInternalLogic: true, assertsInternalBehavior: true })),
    );
    expect(verdict.tier).toBe('unit');
    expect(verdict.reason).toContain('单元');
  });
});

describe('SK-04 档位分类器：排他硬规则', () => {
  it('E2E 排他：单接口调用不算 E2E，落到 API 契约', () => {
    const verdict = classifyTier(
      customScenario(
        'S5',
        baseFacts({
          fullBusinessGoal: true,
          hasEntryAndExit: true,
          crossesSystemBoundary: true,
          singleInterfaceCall: true,
          singleInterfaceContract: true,
          assertsOnContractFields: true,
        }),
      ),
    );
    expect(verdict.tier).toBe('api-contract');
    expect(verdict.reason).toContain('E2E 排他：单接口调用不算 E2E');
  });

  it('E2E 排他：单服务内部逻辑不算 E2E，落到单元', () => {
    const verdict = classifyTier(
      customScenario(
        'S6',
        baseFacts({
          fullBusinessGoal: true,
          hasEntryAndExit: true,
          crossesSystemBoundary: true,
          singleServiceInternalLogic: true,
        }),
      ),
    );
    expect(verdict.tier).toBe('unit');
    expect(verdict.reason).toContain('E2E 排他：单服务内部逻辑不算 E2E');
  });

  it('E2E 排他：未跨系统边界/服务链路（单模块内交互）不算 E2E', () => {
    const verdict = classifyTier(
      customScenario(
        'S7',
        baseFacts({ fullBusinessGoal: true, hasEntryAndExit: true, crossModuleInteraction: true }),
      ),
    );
    expect(verdict.tier).not.toBe('e2e');
    expect(verdict.reason).toContain('未跨系统边界/服务链路');
  });

  it('API 排他：涉及跨接口的完整业务流 → 升 E2E', () => {
    const verdict = classifyTier(
      customScenario(
        'S8',
        baseFacts({
          fullBusinessGoal: true,
          hasEntryAndExit: true,
          singleInterfaceContract: true,
          assertsOnContractFields: true,
          crossInterfaceFullFlow: true,
        }),
      ),
    );
    expect(verdict.tier).toBe('e2e');
    expect(verdict.reason).toContain('API 排他：涉及跨接口的完整业务流');
  });

  it('API 排他：断言深入实现行为（内部状态）→ 非契约级，落到集成', () => {
    const verdict = classifyTier(
      customScenario(
        'S9',
        baseFacts({
          singleInterfaceContract: true,
          assertsOnContractFields: true,
          assertsInternalBehavior: true,
          crossModuleInteraction: true,
        }),
      ),
    );
    expect(verdict.tier).toBe('integration');
    expect(verdict.reason).toContain('API 排他：断言深入实现行为');
  });

  it('集成排他：单服务内部逻辑 → 单元（即使标注了跨模块交互的矛盾事实）', () => {
    const verdict = classifyTier(
      customScenario(
        'S10',
        baseFacts({ crossModuleInteraction: true, singleServiceInternalLogic: true }),
      ),
    );
    expect(verdict.tier).toBe('unit');
    expect(verdict.reason).toContain('集成排他：单服务内部逻辑');
  });

  it('单元排他：被测对象是契约可描述的接口 → 不算单元，按契约级处理（低置信）', () => {
    const verdict = classifyTier(
      customScenario('S11', baseFacts({ singleInterfaceContract: true })),
    );
    expect(verdict.tier).toBe('api-contract');
    expect(verdict.reason).toContain('单元排他');
  });
});

describe('SK-04 档位分类器：描述文本启发式（不接 LLM，确定性关键词）', () => {
  it('端到端旅程描述 → E2E', () => {
    const verdict = classifyScenarioDescription('S12', '用户通过 UI 完成一次下单，订单落库并通知外部系统');
    expect(verdict.tier).toBe('e2e');
  });

  it('单接口契约描述（错误码/鉴权/状态码）→ API 契约', () => {
    const verdict = classifyScenarioDescription(
      'S13',
      '校验单个 endpoint 的入参结构、必填性与错误码、鉴权、状态码',
    );
    expect(verdict.tier).toBe('api-contract');
  });

  it('跨服务调用链/消息传递描述 → 集成', () => {
    const verdict = classifyScenarioDescription(
      'S14',
      '验证订单服务与库存服务之间的调用链与消息传递、替身返回',
    );
    expect(verdict.tier).toBe('integration');
  });

  it('单函数分支/边界条件描述 → 单元', () => {
    const verdict = classifyScenarioDescription('S15', '单服务内函数的分支覆盖、边界条件与异常路径');
    expect(verdict.tier).toBe('unit');
  });

  it('extractFactsFromText 确定性：同文本同事实', () => {
    const a = extractFactsFromText('跨模块调用链与消息传递');
    const b = extractFactsFromText('跨模块调用链与消息传递');
    expect(a).toEqual(b);
    expect(a.crossModuleInteraction).toBe(true);
  });
});

describe('SK-04 档位分类器：确定性', () => {
  it('一条候选场景只能归属一档（同输入同输出）', () => {
    const scenarioInput = customScenario(
      'S16',
      baseFacts({ fullBusinessGoal: true, hasEntryAndExit: true, crossesSystemBoundary: true }),
    );
    const first = classifyTier(scenarioInput);
    const second = classifyTier(scenarioInput);
    expect(first).toEqual(second);
    const tiers: Tier[] = ['e2e', 'api-contract', 'integration', 'unit'];
    expect(tiers).toContain(first.tier);
  });
});
