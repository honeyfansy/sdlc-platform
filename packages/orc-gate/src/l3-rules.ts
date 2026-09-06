/**
 * @dlc/orc-gate — M-ORC-02 门禁编排：L3 规则集（v1）配置化（WBS 7.1：LLM 标志风险）。
 *
 * LLM 标志门禁 = 只标记不阻断（V2）：第三层门禁只标记提醒，不阻断流转，由人裁决。
 * 与 L1/L2 确定性阻断不同，L3 命中规则只产出 L3Evaluation.flagged=true + risk 聚合
 * + reasoning 命中清单，decision 由 GateChain 按 shadow 模式映射为 flag（不阻断）。
 *
 * 规则集可版本化演进：L3RuleSet = id/version/rules[]，同一 id 可多版本共存
 * （l3-rules-v1 → v2 …），L3RuleRegistry 按 version 注册/取用，默认注册表预置
 * l3-rules-v1（四条规则，severity 全部 info/warn —— 只标记不阻断）。
 *
 * 职责边界：真实 LLM 评估由 plugin-runtime gate-l3 provider-llm 承载（集成阶段）；
 * 此处是 orc-gate 侧的确定性规则集 —— 每条规则在评估可见面（产物引用 + based_on
 * 版本快照 + 上游输入引用，不含产物内容）上做可解释判定（同一输入 → 同一输出，
 * F-406 防评估器漂移）。内容级语义（如密钥扫描原文、语义质量）需 ArtifactStore
 * 内容访问 / LLM，属 plugin-runtime 范围，规则描述中明示元数据面启发式边界。
 *
 * 注入方式：GateChainDeps.l3RuleSet（可选）→ GateChainImpl 构造 RuleBasedL3Evaluator；
 * 不注入时保持 MockEvaluator 缺省行为不变（构造签名不破坏）。
 */

import type { L3Evaluation, L3EvaluationInput, L3Evaluator } from './types.js';

/** L3 规则严重度：只标记不阻断（V2）—— 全部命中只出 flag，不产 block 语义 */
export type L3RuleSeverity = 'info' | 'warn';

/** 单条规则（纯数据：求值语义由 RuleBasedL3Evaluator 按 id 确定性派发） */
export interface L3Rule {
  /** 规则 id（规则集内唯一；reasoning/证据中引用） */
  id: string;
  /** 规则说明（人可读，人裁决依据） */
  description: string;
  /** 严重度：任一 warn 命中 → risk=high；仅 info 命中 → risk=medium */
  severity: L3RuleSeverity;
  /** 规则求值器引用（真实 LLM 语义由 plugin-runtime gate-l3 provider-llm 承载） */
  evaluatorRef: string;
}

/** 规则集：id + 版本化版本 + 规则列表（版本化演进：同名规则集可多版本共存） */
export interface L3RuleSet {
  /** 规则集 id */
  id: string;
  /** 规则集版本（注册键：registry.get(version)） */
  version: string;
  rules: L3Rule[];
}

/** 单规则命中结果（reasoning 列出命中规则 + 线索，人裁决依据） */
export interface L3RuleHit {
  ruleId: string;
  severity: L3RuleSeverity;
  description: string;
  evaluatorRef: string;
  /** 命中线索（可多条；判定依据 + 脱敏处理） */
  clues: string[];
}

// ==================== 预置规则集 l3-rules-v1 ====================

export const RULE_TRACEABILITY_GAP = 'traceability-gap';
export const RULE_HARDCODED_SECRET = 'hardcoded-secret';
export const RULE_NFR_MISSING = 'nfr-missing';
export const RULE_STYLE_VARIANCE = 'style-variance';
export const RULE_REQ_NFR_CONTENT = 'req-nfr-content';
export const RULE_REQ_ACCEPTANCE_CONTENT = 'req-acceptance-content';
export const RULE_ARCH_TRADEOFF_CONTENT = 'arch-tradeoff-content';
export const RULE_ARCH_ADR_CONTENT = 'arch-adr-content';

/** 需求内容非功能指标关键词（内容级启发式，命中任一词即视为已覆盖 NFR 面） */
const NFR_KEYWORD_RE = /性能|安全|可用|可靠|合规|容量|延迟|吞吐|SLA|备份|恢复|加密|审计/;
/** 需求验收可测性关键词（用户故事 Given/When/Then 或显式验收措辞） */
const ACCEPTANCE_RE = /验收|acceptance|可测|given|when|then|满足条件|验证方式/i;
/** 架构 trade-off 关键词（备选方案/否决/为什么不用） */
const TRADEOFF_RE = /备选|方案对比|trade-?off|否决|为什么不用|替代方案|权衡/;
/** ADR 要素关键词（决策上下文/理由/后果） */
const ADR_RE = /决策|decision|背景|context|后果|consequence|理由|rationale/i;

/** 预置规则集 v1：四条规则，severity 全部 info/warn（只标记不阻断，由人裁决） */
export const L3_RULES_V1: L3RuleSet = {
  id: 'l3-rules',
  version: 'l3-rules-v1',
  rules: [
    {
      id: RULE_TRACEABILITY_GAP,
      description: '可追溯性缺口：上游输入/产物 based_on 版本快照不完整（Level 2 核心观察指标）',
      severity: 'warn',
      evaluatorRef: 'rules/l3/traceability-gap@v1',
    },
    {
      id: RULE_HARDCODED_SECRET,
      description: '硬编码密钥：评估可见元数据面（based_on 值/uri/artifactId）疑似密钥形态（内容级扫描归 plugin-runtime）',
      severity: 'warn',
      evaluatorRef: 'rules/l3/hardcoded-secret@v1',
    },
    {
      id: RULE_NFR_MISSING,
      description: '缺 NFR：存在需求输入但未见 NFR（非功能需求）登记',
      severity: 'info',
      evaluatorRef: 'rules/l3/nfr-missing@v1',
    },
    {
      id: RULE_STYLE_VARIANCE,
      description: '风格漂移：产物元信息头（metaHeader.type/stage）与字段不一致',
      severity: 'info',
      evaluatorRef: 'rules/l3/style-variance@v1',
    },
  ],
};

export const L3_RULES_V1_VERSION = L3_RULES_V1.version;

/** 需求阶段规则集 v1：元数据面（traceability/nfr）+ 内容面（NFR/验收可测性）启发式 */
export const L3_RULES_REQUIREMENT_V1: L3RuleSet = {
  id: 'l3-rules-requirement',
  version: 'l3-rules-requirement-v1',
  rules: [
    {
      id: RULE_TRACEABILITY_GAP,
      description: '可追溯性缺口：上游输入/产物 based_on 版本快照不完整（Level 2 核心观察指标）',
      severity: 'warn',
      evaluatorRef: 'rules/l3/traceability-gap@v1',
    },
    {
      id: RULE_NFR_MISSING,
      description: '缺 NFR：存在需求输入但未见 NFR（非功能需求）登记',
      severity: 'info',
      evaluatorRef: 'rules/l3/nfr-missing@v1',
    },
    {
      id: RULE_REQ_NFR_CONTENT,
      description: '需求内容缺 NFR：需求正文未见性能/安全/可用/合规等非功能指标措辞',
      severity: 'info',
      evaluatorRef: 'rules/l3/req-nfr-content@v1',
    },
    {
      id: RULE_REQ_ACCEPTANCE_CONTENT,
      description: '需求内容缺验收：需求正文未见验收/可测性措辞（验收标准 / Given-When-Then）',
      severity: 'info',
      evaluatorRef: 'rules/l3/req-acceptance-content@v1',
    },
  ],
};
export const L3_RULES_REQUIREMENT_V1_VERSION = L3_RULES_REQUIREMENT_V1.version;

/** 架构阶段规则集 v1：元数据面（traceability）+ 内容面（trade-off/ADR）启发式 */
export const L3_RULES_ARCHITECTURE_V1: L3RuleSet = {
  id: 'l3-rules-architecture',
  version: 'l3-rules-architecture-v1',
  rules: [
    {
      id: RULE_TRACEABILITY_GAP,
      description: '可追溯性缺口：上游输入/产物 based_on 版本快照不完整（Level 2 核心观察指标）',
      severity: 'warn',
      evaluatorRef: 'rules/l3/traceability-gap@v1',
    },
    {
      id: RULE_ARCH_TRADEOFF_CONTENT,
      description: '架构内容缺 trade-off：方案未见备选/否决/为什么不用等权衡表述',
      severity: 'info',
      evaluatorRef: 'rules/l3/arch-tradeoff-content@v1',
    },
    {
      id: RULE_ARCH_ADR_CONTENT,
      description: '架构内容缺 ADR 要素：决策未见背景/理由/后果等 ADR 记录',
      severity: 'info',
      evaluatorRef: 'rules/l3/arch-adr-content@v1',
    },
  ],
};
export const L3_RULES_ARCHITECTURE_V1_VERSION = L3_RULES_ARCHITECTURE_V1.version;

// ==================== 确定性求值语义（按规则 id 派发） ====================

/** 规则 id → 确定性判定：返回命中线索（空数组 = 未命中）。语义只依赖评估可见面。 */
type RuleCheck = (input: L3EvaluationInput) => string[];

/** 疑似密钥形态（元数据面启发式，值脱敏不回写证据；内容级扫描归 plugin-runtime） */
const SECRET_TOKEN_RE =
  /(?:sk-|sk_live_|ghp_|gho_|AKIA[0-9A-Z]{16}|xox[baprs]-|AIza[0-9A-Za-z_-]{35}|-----BEGIN (?:RSA|OPENSSH|EC|DSA) PRIVATE KEY-----)/i;

/** 预置规则语义表：未覆盖的规则 id 按"无法验证 → 标记"处理（只严不松，不静默跳过） */
const RULE_CHECKS: Record<string, RuleCheck> = {
  [RULE_TRACEABILITY_GAP]: (input) => {
    const clues: string[] = [];
    for (const a of input.artifacts) {
      if (Object.keys(a.metaHeader.based_on ?? {}).length === 0) {
        clues.push(`产物 '${a.artifactId}' 未登记输入版本快照（based_on 为空）`);
      }
    }
    for (const upstream of input.stageInputs) {
      if (!(upstream.artifactId in input.basedOn)) {
        clues.push(`上游输入 '${upstream.artifactId}' 未在 based_on 中登记版本`);
      }
    }
    return clues;
  },
  [RULE_HARDCODED_SECRET]: (input) => {
    const clues: string[] = [];
    for (const [key, value] of Object.entries(input.basedOn)) {
      if (SECRET_TOKEN_RE.test(value)) {
        clues.push(`based_on 键 '${key}' 的值疑似硬编码密钥形态（值已脱敏，不写入证据）`);
      }
    }
    for (const a of input.artifacts) {
      if (typeof a.uri === 'string' && SECRET_TOKEN_RE.test(a.uri)) {
        clues.push(`产物 '${a.artifactId}' 的 uri 疑似密钥形态（已脱敏）`);
      }
      if (SECRET_TOKEN_RE.test(a.artifactId)) {
        clues.push(`产物 '${a.artifactId}' 的 artifactId 疑似密钥形态（已脱敏）`);
      }
    }
    return clues;
  },
  [RULE_NFR_MISSING]: (input) => {
    const hasReqUpstream = input.stageInputs.some((a) => a.type === 'req-doc');
    if (!hasReqUpstream) return [];
    const nfrRegistered = 'nfr' in input.basedOn;
    // ArtifactRef.type 是契约有限联合（无 NFR 类型），NFR 信号取 artifactId 含 'nfr'
    const hasNfrUpstream = input.stageInputs.some((a) => a.artifactId.toLowerCase().includes('nfr'));
    if (nfrRegistered || hasNfrUpstream) return [];
    return [`存在需求输入（req-doc）但未见 NFR 登记（based_on 无 'nfr' 键且上游无 nfr 相关输入）`];
  },
  [RULE_STYLE_VARIANCE]: (input) => {
    const clues: string[] = [];
    for (const a of input.artifacts) {
      if (a.metaHeader.stage !== a.stage) {
        clues.push(
          `产物 '${a.artifactId}' metaHeader.stage('${a.metaHeader.stage}') 与字段 stage('${a.stage}') 不一致（风格漂移）`,
        );
      }
      if (a.metaHeader.type !== a.type) {
        clues.push(`产物 '${a.artifactId}' metaHeader.type('${a.metaHeader.type}') 与字段 type('${a.type}') 不一致`);
      }
    }
    return clues;
  },
  [RULE_REQ_NFR_CONTENT]: (input) => {
    const clues: string[] = [];
    for (const [artifactId, content] of Object.entries(input.artifactContents ?? {})) {
      if (!NFR_KEYWORD_RE.test(content)) {
        clues.push(`需求产物 '${artifactId}' 内容未见 NFR 指标关键词（性能/安全/可用/合规/SLA…）`);
      }
    }
    return clues;
  },
  [RULE_REQ_ACCEPTANCE_CONTENT]: (input) => {
    const clues: string[] = [];
    for (const [artifactId, content] of Object.entries(input.artifactContents ?? {})) {
      if (!ACCEPTANCE_RE.test(content)) {
        clues.push(`需求产物 '${artifactId}' 内容未见验收/可测性措辞（验收标准 / Given-When-Then）`);
      }
    }
    return clues;
  },
  [RULE_ARCH_TRADEOFF_CONTENT]: (input) => {
    const clues: string[] = [];
    for (const [artifactId, content] of Object.entries(input.artifactContents ?? {})) {
      if (!TRADEOFF_RE.test(content)) {
        clues.push(`架构产物 '${artifactId}' 内容未见 trade-off 表述（备选方案/否决/为什么不用）`);
      }
    }
    return clues;
  },
  [RULE_ARCH_ADR_CONTENT]: (input) => {
    const clues: string[] = [];
    for (const [artifactId, content] of Object.entries(input.artifactContents ?? {})) {
      if (!ADR_RE.test(content)) {
        clues.push(`架构产物 '${artifactId}' 内容未见 ADR 要素（决策/背景/后果/理由）`);
      }
    }
    return clues;
  },
};

// ==================== 规则集注册表 ====================

/** 规则集注册表：按 version 注册/取用（规则集可版本化演进） */
export class L3RuleRegistry {
  readonly #byVersion = new Map<string, L3RuleSet>();

  /** 注册规则集；版本重复 → 抛错（防静默覆盖导致门禁语义漂移） */
  register(ruleSet: L3RuleSet): L3RuleSet {
    if (this.#byVersion.has(ruleSet.version)) {
      throw new Error(`L3 规则集版本重复注册: '${ruleSet.version}'`);
    }
    this.#byVersion.set(ruleSet.version, ruleSet);
    return ruleSet;
  }

  /** 按版本取规则集（未注册 → undefined） */
  get(version: string): L3RuleSet | undefined {
    return this.#byVersion.get(version);
  }

  /** 已注册版本列表（插入序；空注册表返回空数组） */
  versions(): string[] {
    return [...this.#byVersion.keys()];
  }
}

/** 默认注册表：预置 l3-rules-v1（确定性规则集，只标记不阻断） */
export const DEFAULT_L3_RULE_REGISTRY = new L3RuleRegistry();
DEFAULT_L3_RULE_REGISTRY.register(L3_RULES_V1);
DEFAULT_L3_RULE_REGISTRY.register(L3_RULES_REQUIREMENT_V1);
DEFAULT_L3_RULE_REGISTRY.register(L3_RULES_ARCHITECTURE_V1);

// ==================== RuleBasedL3Evaluator ====================

export const RULE_BASED_MODEL = 'rule-set/l3/deterministic-v1';
export const RULE_BASED_PROMPT_VERSION = 'rules/l3/rule-based/v1';

/**
 * 规则集驱动的 L3 评估器：对 L3RuleSet 逐规则做确定性判定（同一输入 → 同一输出）。
 * - flagged = 命中任一规则（LLM 标志门禁：只标记不阻断，命中不产 block 语义）
 * - risk = severity 聚合：任一 warn → high；否则任一 info → medium；否则 low
 * - score = risk 映射（high 40 / medium 75 / low 100，与 severity 聚合一致）
 * - reasoning = 规则集标识 + 命中规则/线索清单（人裁决依据）
 * 规则 id 无确定性求值实现时按"无法验证 → 标记"处理（只严不松；真实 LLM 语义由
 * plugin-runtime gate-l3 provider-llm 承载）。
 */
export class RuleBasedL3Evaluator implements L3Evaluator {
  readonly ruleSet: L3RuleSet;

  constructor(ruleSet: L3RuleSet) {
    this.ruleSet = ruleSet;
  }

  async evaluate(input: L3EvaluationInput): Promise<L3Evaluation> {
    const hits = this.#evaluateRules(input);
    const risk = this.#aggregateRisk(hits);
    return {
      score: risk === 'high' ? 40 : risk === 'medium' ? 75 : 100,
      risk,
      flagged: hits.length > 0,
      reasoning: this.#reason(hits),
      model: `rule-set/${this.ruleSet.id}@${this.ruleSet.version}`,
      promptVersion: RULE_BASED_PROMPT_VERSION,
    };
  }

  #evaluateRules(input: L3EvaluationInput): L3RuleHit[] {
    const hits: L3RuleHit[] = [];
    for (const rule of this.ruleSet.rules) {
      const check = RULE_CHECKS[rule.id];
      if (!check) {
        // 只严不松：无确定性求值实现的规则无法验证 → 按该规则 severity 标记，交人裁决
        hits.push({
          ruleId: rule.id,
          severity: rule.severity,
          description: rule.description,
          evaluatorRef: rule.evaluatorRef,
          clues: [
            `规则 '${rule.id}' 无确定性求值实现（真实 LLM 语义由 plugin-runtime gate-l3 provider-llm 承载）—— 无法验证，标记待人工裁决`,
          ],
        });
        continue;
      }
      const clues = check(input);
      if (clues.length > 0) {
        hits.push({ ruleId: rule.id, severity: rule.severity, description: rule.description, evaluatorRef: rule.evaluatorRef, clues });
      }
    }
    return hits;
  }

  #aggregateRisk(hits: L3RuleHit[]): L3Evaluation['risk'] {
    if (hits.some((h) => h.severity === 'warn')) return 'high';
    if (hits.length > 0) return 'medium';
    return 'low';
  }

  #reason(hits: L3RuleHit[]): string {
    const head = `ruleset ${this.ruleSet.id}@${this.ruleSet.version}`;
    if (hits.length === 0) {
      return `${head}: 未命中任何规则（LLM 标志门禁=只标记不阻断，待人工裁决）`;
    }
    const parts = hits.map(
      (h) => `'${h.ruleId}'(${h.severity}) ${h.description} — ${h.clues.join('; ')}`,
    );
    return `${head}: ${hits.length} 条规则命中 — ${parts.join(' | ')}`;
  }
}

/** 工厂：从注册表按版本构造（缺省 l3-rules-v1；版本未注册 → 抛错，防静默降严） */
export function createRuleBasedL3Evaluator(
  version: string = L3_RULES_V1_VERSION,
  registry: L3RuleRegistry = DEFAULT_L3_RULE_REGISTRY,
): RuleBasedL3Evaluator {
  const ruleSet = registry.get(version);
  if (!ruleSet) {
    throw new Error(`L3 规则集未注册: '${version}'（已注册: ${registry.versions().join(', ') || '无'}）`);
  }
  return new RuleBasedL3Evaluator(ruleSet);
}
