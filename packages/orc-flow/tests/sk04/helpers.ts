/**
 * SK-04 单测共享 helper —— 场景/事实/状态/用例/清单载体构造 + 脚本化 ToolExecutor mock。
 * 不 import 任何其他 orc-* 包；仅依赖 @dlc/contracts 类型 + sk04 内部纯函数（含 manifest 编码契约）。
 */
import type { StageConfig, StageContext, StageResult, StageState } from '@dlc/contracts';
import type { ToolExecutor, ToolHealth } from '@dlc/contracts-internal';
import { encodeCaseManifest } from '../../src/sk04/schedule.js';
import type {
  BatchId,
  CandidateScenario,
  ScenarioFacts,
  TestCase,
  Tier,
} from '../../src/sk04/types.js';

/** 确定性时钟（测试断言统一时点）。 */
export const FIXED_NOW = '2026-08-28T00:00:00.000Z';

/** 构建 StageState。 */
export function stageState(status: StageState['status'], mode: StageState['mode'] = 'ai'): StageState {
  return { status, mode, artifacts: [], updatedAt: FIXED_NOW };
}

/** 各档位对应的标准语义事实（与 SK-04 §1.3 决策树判定一致）。 */
export function factsFor(tier: Tier): ScenarioFacts {
  switch (tier) {
    case 'e2e':
      return {
        fullBusinessGoal: true,
        hasEntryAndExit: true,
        crossesSystemBoundary: true,
        spansServiceLink: true,
        singleInterfaceCall: false,
        singleInterfaceContract: false,
        assertsOnContractFields: false,
        crossInterfaceFullFlow: false,
        assertsInternalBehavior: false,
        crossModuleInteraction: true,
        singleServiceInternalLogic: false,
      };
    case 'api-contract':
      return {
        fullBusinessGoal: false,
        hasEntryAndExit: false,
        crossesSystemBoundary: false,
        spansServiceLink: false,
        singleInterfaceCall: true,
        singleInterfaceContract: true,
        assertsOnContractFields: true,
        crossInterfaceFullFlow: false,
        assertsInternalBehavior: false,
        crossModuleInteraction: false,
        singleServiceInternalLogic: false,
      };
    case 'integration':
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
        crossModuleInteraction: true,
        singleServiceInternalLogic: false,
      };
    case 'unit':
      return {
        fullBusinessGoal: false,
        hasEntryAndExit: false,
        crossesSystemBoundary: false,
        spansServiceLink: false,
        singleInterfaceCall: false,
        singleInterfaceContract: false,
        assertsOnContractFields: false,
        crossInterfaceFullFlow: false,
        assertsInternalBehavior: true,
        crossModuleInteraction: false,
        singleServiceInternalLogic: true,
      };
  }
}

/** 构建候选场景（facts 按档位标准事实）。 */
export function scenario(
  id: string,
  reqIds: string[],
  tier: Tier,
  contractRef?: string,
): CandidateScenario {
  return {
    id,
    description: `候选场景 ${id}`,
    reqIds,
    contractRef: contractRef ?? reqIds[0] ?? id,
    facts: factsFor(tier),
  };
}

/** 构建测试用例。 */
export function makeCase(
  batch: BatchId,
  scenarioId: string,
  tier: Tier,
  symbolRefs: string[] = [],
): TestCase {
  return {
    caseId: `sk04:${batch}:${scenarioId}`,
    scenarioId,
    tier,
    title: `${scenarioId}（${tier}）用例`,
    asserts: ['断言 1'],
    symbolRefs,
    batch,
    status: 'draft',
  };
}

/** 构建含 sk04 用例清单载体的工具成功结果（工具侧产出契约）。 */
export function manifestResult(batch: BatchId, cases: TestCase[]): StageResult {
  return {
    status: 'SUCCESS',
    artifacts: [
      {
        artifactId: `sk04:manifest:${batch}`,
        type: 'test-case',
        stage: 'test-case',
        version: 'v1',
        uri: encodeCaseManifest(batch, cases),
        checksum: 'sha256:mock',
        metaHeader: {
          type: 'test-case',
          stage: 'test-case',
          generated_at: FIXED_NOW,
          contractVersion: 'v1',
          based_on: {},
        },
      },
    ],
    metrics: { tokens: 10, durationMs: 5, retries: 0 },
  };
}

/** 构建不含清单载体的工具成功结果（缺省产物）。 */
export function plainSuccessResult(): StageResult {
  return {
    status: 'SUCCESS',
    artifacts: [],
    metrics: { tokens: 1, durationMs: 1, retries: 0 },
  };
}

/** 构建工具失败结果。 */
export function failedResult(code = 'EXEC_FAILED', reason = '执行异常'): StageResult {
  return {
    status: 'FAILED',
    artifacts: [],
    failure: { code, reason, retryable: false },
    metrics: { tokens: 0, durationMs: 0, retries: 0 },
  };
}

/** 脚本化 ToolExecutor：按 ctx.goalRef（sk04:t1 / sk04:t2）返回脚本结果；未脚本化 → FAILED。 */
export class ScriptedExecutor implements ToolExecutor {
  calls: Array<{ ctx: StageContext; cfg: StageConfig }> = [];

  constructor(private readonly script: ReadonlyMap<string, StageResult>) {}

  async executeStage(ctx: StageContext, cfg: StageConfig): Promise<StageResult> {
    this.calls.push({ ctx, cfg });
    return this.script.get(ctx.goalRef ?? '') ?? failedResult('NO_SCRIPT', '未脚本化执行结果');
  }

  async health(): Promise<ToolHealth> {
    return { ok: true, version: 'mock' };
  }
}
