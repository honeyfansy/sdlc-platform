/**
 * M-ORC-05 — F-1000a 阶段库（10 预置阶段）。
 *
 * 平台预置阶段库，团队只能从库中挑选组装（F-1000b），**不开放创建全新阶段**。
 * 每阶段自带：默认产物类型 / 门禁默认（L1/L2/L3）/ 人工把关默认（契约#4）/ 提示词默认 / 默认 mode / 默认 optional / 必做标记。
 * 各阶段定义对应《接缝设计-编排层与引擎契约-v0.3.md》§5.3 阶段库表。
 */
import type { FlowTemplate, GateConfig, HumanGateConfig } from '@dlc/contracts';

/**
 * 阶段库 id（10 预置阶段）。
 * 注：code-review 已由 @dlc/contracts 的 StageNode.libraryRef 联合正式纳入
 * （契约解冻：原 'cr' 阶段库先行 → 现以 'code-review' 全称入契约），
 * orc-flow 默认模板侧不再需要类型断言桥接（见 default-template.ts）。
 */
export type StageLibraryId =
  | 'prepare'
  | 'requirement'
  | 'architecture'
  | 'test-strategy'
  | 'test-case'
  | 'develop'
  | 'code-review'
  | 'test'
  | 'document'
  | 'cicd';

export const STAGE_LIBRARY_IDS: readonly StageLibraryId[] = [
  'prepare',
  'requirement',
  'architecture',
  'test-strategy',
  'test-case',
  'develop',
  'code-review',
  'test',
  'document',
  'cicd',
];

/** 阶段库条目（平台预置；团队不可新建） */
export interface StageDefinition {
  libraryRef: StageLibraryId;
  name: string;
  /** 人机阶段 / 纯机器阶段（§2.2） */
  nature: 'human-machine' | 'ai-driven';
  /** 默认产物类型（团队不覆盖时生效） */
  artifactTypes: string[];
  /** 门禁默认配置（L1/L2/L3）—— 全局底线的最低一层（F-1002） */
  defaultGates: GateConfig;
  /** 提示词默认模板引用（F-1003 就近覆盖的底座） */
  defaultPromptRef?: string;
  /** 人工把关默认配置（契约#4） */
  defaultHumanGate?: HumanGateConfig;
  /** 默认 mode（与接入配置表四态衔接） */
  defaultMode: 'ai' | 'manual' | 'skip';
  /** 默认 optional（模板未声明时生效） */
  defaultOptional: boolean;
  /** 平台必做阶段（F-1005 阶段齐备：缺失 / optional=true / mode=skip 均校验失败） */
  mandatory: boolean;
  /**
   * 打回/回退上限（E2 MVP：按模板可配置，注入 orc-flow 的 resolveReworkLimits）。
   * 缺省字段 = 引擎全局默认（FlowEngineOptions.maxRollbacks / maxCrRejects，均默认 3）。
   * 注：StageConfigOverride 无此字段（契约冻结，零 schema 变更），模板级覆盖由组合根
   * 在 createReworkLimitsResolver 的 overrides 参数提供；契约解冻后移入 StageConfigOverride。
   */
  reworkLimits?: { maxRollbacks?: number; maxCrRejects?: number };
}

/**
 * F-1000a 阶段库（10 预置阶段）。
 *
 * 门禁/人工默认来源：§5.3 阶段库表（L1 规范 / L2 矛盾检测 / L3 shadow / 人工节点默认开关）。
 * 注：schema / evaluatorRef / promptRef 均为引用名占位，真实内容存储（schema 库 / 提示词仓库 /
 * L3 评估器注册表）留集成阶段；F-1005 只做引用可解析性（非空）检查。
 */
export const STAGE_LIBRARY: Readonly<Record<StageLibraryId, StageDefinition>> = {
  prepare: {
    libraryRef: 'prepare',
    name: '准备',
    nature: 'human-machine',
    artifactTypes: ['charter', 'baseline'],
    // TODO(I1): 各阶段产物 schema（charter/req-doc 等）未定义，L1 收敛为默认 metaHeader 检查兜底。
    defaultGates: {},
    defaultPromptRef: 'prompt/prepare',
    defaultHumanGate: { enabled: true },
    defaultMode: 'manual',
    defaultOptional: false,
    mandatory: true,
  },
  requirement: {
    libraryRef: 'requirement',
    name: '需求',
    nature: 'human-machine',
    artifactTypes: ['req-doc'],
    // TODO(I1): 需求矛盾检测（req-conflict-detect）L2 规则待实现（需需求级语义分析）；
    //   当前收敛为仅 L1 schema 检查 + 人工 Gate，避免"未知规则=违规"误打回。
    defaultGates: {},
    defaultPromptRef: 'prompt/req',
    defaultHumanGate: { enabled: true },
    defaultMode: 'manual',
    defaultOptional: false,
    mandatory: true,
  },
  architecture: {
    libraryRef: 'architecture',
    name: '架构/设计',
    nature: 'human-machine',
    artifactTypes: ['arch-doc'],
    defaultGates: {},
    defaultPromptRef: 'prompt/arch',
    defaultHumanGate: { enabled: true },
    defaultMode: 'manual',
    defaultOptional: false,
    mandatory: true,
  },
  'test-strategy': {
    libraryRef: 'test-strategy',
    name: '测试策略（可选）',
    nature: 'ai-driven',
    artifactTypes: ['test-strategy'],
    // 策略 review 为人工节点（阻断式）而非 L1/L2/L3 门禁 → defaultGates 留空
    defaultGates: {},
    defaultPromptRef: 'prompt/test-prep',
    // TODO(seams)：HumanGateConfig.nodes 枚举仅含 'dev-verify'|'doc-archive'|'test-case-review'，
    // 缺少"策略 review"节点；当前 nodes 留空，阻断语义用 blocking=true 表达（见 REPORT.md）。
    defaultHumanGate: { enabled: true, blocking: true },
    defaultMode: 'ai',
    defaultOptional: true,
    mandatory: false,
  },
  'test-case': {
    libraryRef: 'test-case',
    name: '用例生成（必做）',
    nature: 'ai-driven',
    artifactTypes: ['test-case'],
    defaultGates: {
      // TODO(I1): 用例粒度-承诺对照（test-case-granularity-commit）由 B2 SK-04 的 L1 承诺登记检查承接；
      //   L2 收敛为 ac-mapping-coverage（B1 用例计划完整度，report-only）。
      l2: { rules: ['ac-mapping-coverage'] },
    },
    defaultPromptRef: 'prompt/test-case',
    defaultHumanGate: { enabled: true, blocking: true, nodes: ['test-case-review'] },
    defaultMode: 'ai',
    defaultOptional: false,
    mandatory: true,
  },
  develop: {
    libraryRef: 'develop',
    name: '开发',
    nature: 'ai-driven',
    artifactTypes: ['code'],
    defaultGates: {
      l2: { rules: ['required-artifact-types:code'] },
      l3: { evaluatorRef: 'evaluator/dev-l3', mode: 'shadow' },
    },
    defaultPromptRef: 'prompt/dev',
    defaultHumanGate: { enabled: false, nodes: ['dev-verify'] },
    defaultMode: 'ai',
    defaultOptional: false,
    mandatory: true,
    // E2：develop 是打回目标（rejectToStepKey），回退开发次数上限按模板可配置（引擎全局默认 3）。
    reworkLimits: { maxRollbacks: 3 },
  },
  'code-review': {
    libraryRef: 'code-review',
    name: '代码评审（小循环）',
    nature: 'ai-driven',
    artifactTypes: ['code-review-result'],
    // 评审结论由 CodeReviewResult（契约已冻结）承载：verdict=reject → 经节点 rejectToStepKey='develop'
    // 打回开发（现有 rollbackTo + 人工 submitDecision reject 路径）。
    // TODO(缺口⑦ 第 2 步)：自动回流 —— verdict=reject / failed>0 免人工 submitDecision 直接打回，
    //   MVP 先走「needs-review/blocked + rejectToStepKey → 人工 submitDecision reject 打回」。
    defaultGates: {},
    defaultPromptRef: 'prompt/cr',
    defaultHumanGate: { enabled: false },
    defaultMode: 'ai',
    defaultOptional: false,
    mandatory: false,
    // E1/E2：CR 打回单独计数上限（maxCrRejects，独立于回退开发次数 maxRollbacks）按模板可配置。
    reworkLimits: { maxCrRejects: 3 },
  },
  test: {
    libraryRef: 'test',
    name: '测试',
    nature: 'ai-driven',
    artifactTypes: ['test-result-report'],
    defaultGates: {},
    defaultPromptRef: 'prompt/test',
    defaultHumanGate: { enabled: false },
    defaultMode: 'ai',
    defaultOptional: false,
    mandatory: true,
  },
  document: {
    libraryRef: 'document',
    name: '文档',
    nature: 'ai-driven',
    artifactTypes: ['doc'],
    defaultGates: {},
    defaultPromptRef: 'prompt/doc',
    defaultHumanGate: { enabled: false, nodes: ['doc-archive'] },
    defaultMode: 'ai',
    defaultOptional: false,
    mandatory: true,
  },
  cicd: {
    libraryRef: 'cicd',
    name: 'CI/CD（扩展点）',
    nature: 'ai-driven',
    artifactTypes: ['cicd-config'],
    // 门禁/人工默认"待定（扩展期）"：首期不预设，团队按需在模板 config 中覆盖
    defaultGates: {},
    defaultPromptRef: 'prompt/cicd',
    defaultMode: 'ai',
    defaultOptional: true,
    mandatory: false,
  },
};

/** 全局底线模板 id（F-1001；仓库无该 id 的 global 模板时回退内置默认） */
export const DEFAULT_GLOBAL_TEMPLATE_ID = 'global/dlc-default';
export const DEFAULT_GLOBAL_TEMPLATE_VERSION = 'v1.0.0';

/**
 * 平台内置默认全局模板（§5.8 默认流程 JSON 示例）：六阶段 + 测试准备/用例生成，不含 CI/CD。
 * 节点不带 config → 各阶段基线回退阶段库默认（F-1001 全局底线 = 阶段库默认）。
 * 每次返回全新实例（避免调用方误改共享对象）。
 */
export function getDefaultGlobalTemplate(): FlowTemplate {
  return {
    id: DEFAULT_GLOBAL_TEMPLATE_ID,
    version: DEFAULT_GLOBAL_TEMPLATE_VERSION,
    name: 'DLC 默认流程（六阶段 + 测试准备/用例生成）',
    scope: 'global',
    status: 'active',
    nodes: [
      { stageId: 'prepare', libraryRef: 'prepare', dependsOn: [], optional: false, mode: 'manual' },
      {
        stageId: 'requirement',
        libraryRef: 'requirement',
        dependsOn: [{ nodeId: 'prepare', waitFor: 'all' }],
        optional: false,
        mode: 'manual',
      },
      {
        stageId: 'architecture',
        libraryRef: 'architecture',
        dependsOn: [{ nodeId: 'requirement', waitFor: 'all' }],
        optional: false,
        mode: 'manual',
      },
      {
        stageId: 'test-strategy',
        libraryRef: 'test-strategy',
        dependsOn: [{ nodeId: 'requirement', waitFor: 'any' }],
        optional: true,
        mode: 'ai',
      },
      {
        stageId: 'test-case',
        libraryRef: 'test-case',
        dependsOn: [
          { nodeId: 'requirement', waitFor: 'all' },
          { nodeId: 'architecture', waitFor: 'all' },
          { nodeId: 'test-strategy', waitFor: 'any', optional: true },
        ],
        optional: false,
        mode: 'ai',
      },
      {
        stageId: 'develop',
        libraryRef: 'develop',
        dependsOn: [{ nodeId: 'architecture', waitFor: 'all' }],
        optional: false,
        mode: 'ai',
      },
      {
        stageId: 'test',
        libraryRef: 'test',
        dependsOn: [
          { nodeId: 'develop', waitFor: 'all' },
          { nodeId: 'test-case', waitFor: 'all' },
        ],
        optional: false,
        mode: 'ai',
      },
      {
        stageId: 'document',
        libraryRef: 'document',
        dependsOn: [{ nodeId: 'test', waitFor: 'all' }],
        optional: false,
        mode: 'ai',
      },
    ],
  };
}

/**
 * E2：单阶段打回/回退上限（注入 orc-flow FlowEngineOptions.resolveReworkLimits 的载荷）。
 * 字段缺省 = 引擎全局默认（maxRollbacks / maxCrRejects，均默认 3）。
 */
export interface StageReworkLimits {
  maxRollbacks?: number;
  maxCrRejects?: number;
}

/**
 * E2 MVP：构建 `resolveReworkLimits(stageId) => StageReworkLimits | undefined` 注入函数
 * （接 orc-flow FlowEngineOptions.resolveReworkLimits）。
 *
 * 解析链（按模板节点 → 阶段）：
 *  - 阶段库默认：`STAGE_LIBRARY[node.libraryRef].reworkLimits`（平台预置，如 develop=maxRollbacks、
 *    code-review=maxCrRejects），模板引用该库阶段即生效；
 *  - 模板/项目级覆盖：`overrides[stageId]` 就近覆盖（契约冻结期 StageConfigOverride 无此字段，
 *    由组合根按模板/项目元数据提供；契约解冻后移入模板声明）。
 *  - 未配置任何上限的阶段 → 返回 undefined = 引擎走全局默认（向后兼容）。
 *
 * 用法（组合根）：`resolveReworkLimits: createReworkLimitsResolver(template, overrides)`。
 */
export function createReworkLimitsResolver(
  template?: Pick<FlowTemplate, 'nodes'>,
  overrides?: Record<string, StageReworkLimits>,
): (stageId: string) => StageReworkLimits | undefined {
  const limitsByStage = new Map<string, StageReworkLimits>();
  for (const node of template?.nodes ?? []) {
    const lib = STAGE_LIBRARY[node.libraryRef];
    const base = lib?.reworkLimits;
    const override = overrides?.[node.stageId];
    if (base === undefined && override === undefined) continue;
    limitsByStage.set(node.stageId, { ...base, ...override });
  }
  return (stageId) => limitsByStage.get(stageId);
}
