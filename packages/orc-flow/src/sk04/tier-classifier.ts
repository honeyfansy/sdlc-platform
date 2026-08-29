/**
 * SK-04 档位分类器（纯函数）—— 按《SK04-用例粒度档位设计-v1.md》§1.3 的 Q1→Q3 决策树 + 排他硬规则定档。
 *
 * 决策树（§1.3）：
 *   Q1 覆盖"用户可感知的完整业务目标"吗？ ──是──▶ E2E
 *   Q2 被测对象是"单个接口契约"且断言基于契约字段吗？ ──是──▶ API 契约
 *   Q3 涉及"跨 ≥2 模块/服务的交互"吗？ ──是──▶ 集成 ｜ 否──▶ 单元
 *
 * 排他硬规则（§1.3 判定硬规则表，防止误判）：
 *   - E2E 排他：单接口调用、单函数逻辑、单模块内交互 不算 E2E；E2E 必须有完整业务目标（入口+出口+跨边界/服务链路）。
 *   - API 排他：涉及跨接口的完整业务流 → 升 E2E；断言深入实现行为（内部状态）→ 非契约级。
 *   - 集成排他：单服务内部逻辑 → 单元；完整用户旅程 → E2E；单接口契约 → API。
 *   - 单元排他：被测对象是"契约可描述的接口"或"用户旅程"时不算单元。
 *
 * MVP 输入 = 结构化语义事实（`ScenarioFacts`，策略阶段/人工标注）或描述文本启发式（`extractFactsFromText`，
 * 确定性关键词匹配，不接真实 LLM）。输出 `{ scenarioId, tier, reason }`，一条候选场景只能归一档。
 */
import type { CandidateScenario, ScenarioFacts, Tier, TierVerdict } from './types.js';

/** 全部语义事实的零值（布尔全 false），供文本启发式逐项点亮。 */
const EMPTY_FACTS: ScenarioFacts = {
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
};

/** 文本启发式规则：命中模式 → 点亮对应事实（确定性关键词匹配；显式 facts 优先，此路径仅作便捷入口）。 */
const TEXT_RULES: ReadonlyArray<{ facts: ReadonlyArray<keyof ScenarioFacts>; patterns: RegExp }> = [
  {
    facts: ['fullBusinessGoal'],
    patterns:
      /完整业务目标|用户旅程|业务闭环|端到端|从头到尾|一次下单|一次注册|一次对账|业务目标|end-to-end|full journey|complete business/i,
  },
  { facts: ['hasEntryAndExit'], patterns: /入口|出口|可观测|持久化|落库|外部系统响应|外部系统|通知/i },
  { facts: ['crossesSystemBoundary'], patterns: /跨系统|系统边界|跨边界|多系统|外部系统|跨.*系统|持久化到|写入.*库/i },
  { facts: ['spansServiceLink'], patterns: /跨.*服务|多服务|服务链路|跨服务|multiple services|service chain/i },
  {
    facts: ['singleInterfaceCall'],
    patterns: /单接口|单个接口|一次接口调用|仅.*接口|single (endpoint|api|call)/i,
  },
  {
    facts: ['singleInterfaceContract'],
    patterns: /接口契约|endpoint|api 契约|消息 schema|契约字段|错误码|鉴权|状态码|rpc|openapi|swagger|响应结构|入参|出参/i,
  },
  {
    facts: ['assertsOnContractFields'],
    patterns: /断言.*(契约|字段|状态码|错误码|结构)|校验.*(入参|出参|必填)|字段必填|类型.*枚举|响应结构/i,
  },
  { facts: ['crossInterfaceFullFlow'], patterns: /跨接口|多接口|跨多个接口|跨接口.*完整/i },
  {
    facts: ['assertsInternalBehavior'],
    patterns: /内部状态|实现细节|私有方法|internal state|implementation detail|内部实现/i,
  },
  {
    facts: ['crossModuleInteraction'],
    patterns:
      /跨模块|跨服务|服务间|模块交互|调用链|消息传递|数据流转|替身|桩|stub|调用时序|异常传播|事务边界|microservice/i,
  },
  {
    facts: ['singleServiceInternalLogic'],
    // 注意：'单服务' 用 CJK 左边界负向断言，避免误命中"订单服务/库存服务"等子串。
    patterns:
      /(?<![\u4e00-\u9fa5])单服务|服务内|内部逻辑|单函数|函数|方法|分支覆盖|边界条件|异常路径|状态转换|代码单元/i,
  },
];

/** 从场景描述文本确定性提取语义事实（best-effort；显式 facts 命中时以显式为准）。 */
export function extractFactsFromText(description: string): ScenarioFacts {
  const facts: ScenarioFacts = { ...EMPTY_FACTS };
  for (const rule of TEXT_RULES) {
    if (rule.patterns.test(description)) {
      for (const fact of rule.facts) facts[fact] = true;
    }
  }
  return facts;
}

/** 便捷入口：仅给场景描述（+可选映射信息），先启发式提取事实再走决策树。 */
export function classifyScenarioDescription(
  id: string,
  description: string,
  extra?: Pick<CandidateScenario, 'reqIds' | 'contractRef'>,
): TierVerdict {
  return classifyTier({
    id,
    description,
    reqIds: extra?.reqIds ?? [],
    contractRef: extra?.contractRef,
    facts: extractFactsFromText(description),
  });
}

/**
 * 档位分类器（纯函数、确定性）：按 Q1→Q3 决策树 + 排他硬规则定档。
 * 排他规则以"排除 → 落到下一层"方式内联在决策路径中，并在 reason 中标注触发规则。
 */
export function classifyTier(scenario: CandidateScenario): TierVerdict {
  const f = scenario.facts;
  const notes: string[] = [];

  // ---------------------------------------------------------------------
  // Q1：覆盖"用户可感知的完整业务目标"（有入口、有出口、跨 ≥1 系统边界 或 ≥2 服务链路）
  // ---------------------------------------------------------------------
  const q1 =
    f.fullBusinessGoal &&
    f.hasEntryAndExit !== false &&
    (f.crossesSystemBoundary || f.spansServiceLink);
  // E2E 排他硬规则：单接口调用 / 单服务内部逻辑 不算 E2E；单模块内交互（无边界跨越）被 q1 天然排除。
  const e2eExcluded = f.singleInterfaceCall || f.singleServiceInternalLogic;

  if (q1 && !e2eExcluded) {
    return verdict(scenario, 'e2e', 'Q1：覆盖完整业务目标（入口+出口，跨系统边界/服务链路）→ E2E', notes);
  }
  if (q1 && e2eExcluded) {
    if (f.singleInterfaceCall) notes.push('E2E 排他：单接口调用不算 E2E');
    if (f.singleServiceInternalLogic) notes.push('E2E 排他：单服务内部逻辑不算 E2E');
  } else if (f.fullBusinessGoal && !q1) {
    notes.push('E2E 排他：未跨系统边界/服务链路，不满足 E2E 完整业务目标条件');
  }

  // API 排他硬规则：涉及跨接口的完整业务流 → 升 E2E（需满足 E2E 完整业务目标约束）。
  if (f.crossInterfaceFullFlow && f.fullBusinessGoal && !e2eExcluded) {
    return verdict(scenario, 'e2e', 'API 排他：涉及跨接口的完整业务流 → 升 E2E', notes);
  }

  // ---------------------------------------------------------------------
  // Q2：被测对象是"单个接口契约"且断言基于契约字段
  // ---------------------------------------------------------------------
  if (f.singleInterfaceContract && f.assertsOnContractFields) {
    // API 排他：断言深入实现行为（内部状态）→ 不是契约级，落到 Q3。
    if (f.assertsInternalBehavior) {
      notes.push('API 排他：断言深入实现行为（内部状态）→ 非契约级');
    } else {
      return verdict(scenario, 'api-contract', 'Q2：单个接口契约 + 断言基于契约字段 → API 契约', notes);
    }
  } else if (f.singleInterfaceContract && !f.assertsOnContractFields) {
    notes.push('Q2 未命中：断言不基于契约字段');
  }

  // ---------------------------------------------------------------------
  // Q3：涉及"跨 ≥2 模块/服务的交互"（调用链/消息传递/数据流转/替身/事务边界）
  // 注：完整用户旅程 → E2E 已在 Q1 处理（q1 && !e2eExcluded 已返回 e2e）；
  // 此处若 facts 不一致（fullBusinessGoal 但无边界跨越），按交互层级处理，不强行升级 E2E。
  // ---------------------------------------------------------------------
  if (f.crossModuleInteraction && !f.singleServiceInternalLogic) {
    return verdict(scenario, 'integration', 'Q3：跨 ≥2 模块/服务交互（调用链/消息/数据流转）→ 集成', notes);
  }

  // ---------------------------------------------------------------------
  // 兜底：单元（含单元排他守卫）
  // ---------------------------------------------------------------------
  if (f.singleServiceInternalLogic && f.crossModuleInteraction) {
    notes.push('集成排他：单服务内部逻辑 → 单元');
  }
  // 单元排他：被测对象是"契约可描述的接口"→ 不算单元，按契约级处理（缺契约字段断言标记，低置信）。
  if (f.singleInterfaceContract && !f.crossModuleInteraction && !f.singleServiceInternalLogic) {
    notes.push('单元排他：被测对象是契约可描述的接口 → 不算单元');
    return verdict(scenario, 'api-contract', '按契约级处理（缺契约字段断言标记，低置信）', notes);
  }
  return verdict(scenario, 'unit', 'Q3 否（单服务内部逻辑/代码单元）→ 单元', notes);
}

/** 组装裁决结果：main = 主决策路径，notes = 触发的排他硬规则说明。 */
function verdict(scenario: CandidateScenario, tier: Tier, main: string, notes: string[]): TierVerdict {
  return { scenarioId: scenario.id, tier, reason: [main, ...notes].join('；') };
}
