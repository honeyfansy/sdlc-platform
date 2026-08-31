/**
 * @dlc/orc-gate — 门禁 hook 化（缺口③）：L1/L2/L3 封装成可组装校验 hook。
 *
 * 背景：门禁 L1/L2/L3 原本是独立 GateChain（applyResult 产物生成后跑，ArtifactRef 级全量校验），
 * hook（pre/post）是另一套 HookRuntime（plugin-runtime hook-runtime seam）——两套割裂。
 * 本文件把 L1/L2/L3 封装成符合 StageHook 接口的 hook（id/phase/run），可作 pre/post hook 挂载，
 * 阶段可灵活组装（「查前一阶段」挂在下阶段的 prev hook）。
 *
 * ── 与现有 GateChain 并存（不替代，只补充）─────────────────────────────
 *   GateChain（applyResult） = ArtifactRef 级全量校验（metaHeader schema + 全部 L2 规则 + L3 评估
 *                             + evidence 证据链 + decision/decidedBy 汇聚）
 *   GateHook（本文件）        = string[] 级可组装校验（stage 配置 postHooks/prevHooks 挂载，确定性）
 *   MVP 桥接：StageHook.run 的 artifacts 是 string[]（不是 ArtifactRef[]），gate hook 对 string[] 做
 *   L1/L2/L3 的可判定子集校验（metaHeader 字段存在性、git 工程完整性等纯文本/规则判定）；
 *   产物文本若能 JSON.parse 成 artifact 形状（含 metaHeader/artifactId）→ 直接复用 runL1 纯函数
 *   深校验；完整 ArtifactRef 级校验仍走现有 GateChain。
 *
 * ── 三个 hook ─────────────────────────────────────────────────────────
 *   gate:l1  phase='post'（构造可指定 'pre'）
 *            L1 metaHeader 校验：文本产物须含 type/stage/generated_at/contractVersion 字样
 *            （产物元信息头，契约#5）+ 契约版本兼容（G-12，复用 isContractVersionCompatible）+
 *            generated_at 可解析；JSON 产物走 runL1 全量（metaHeader schema + 基本字段非空）。
 *            违规 → violations（post hook 可阻断）。
 *   gate:l2  phase='post'（构造可指定 'pre'）
 *            L2 规则子集（string[] 级可判定子集）：required-artifact-types（按文本 `type:` 标记
 *            判定产物类型齐备）+ git-engineering-completeness（复用 checkGitEngineeringCompleteness
 *            纯函数，按 `repo:`/`branch:`/`architecture-schema:` 标记判定工程 git 完整性）。
 *            默认规则 = git-engineering-completeness（只严不松：缺 repo/branch/架构 schema 声明即违规）。
 *            违规 → violations（post hook 可阻断）。
 *   gate:l3  phase='post'（构造可指定 'pre'）
 *            L3 评估（默认 l3-rules-v1 规则集 RuleBasedL3Evaluator）：桥接 string[] → L3EvaluationInput
 *            （stageInputs 空，上游对照留 GateChain），命中规则 → violations 标记风险，但 ok 恒 true
 *            —— LLM 标志门禁：只标记不阻断，由人裁决。
 *
 * ── L3「只标记不阻断」与 HookRuntime 聚合的边界说明 ──────────────────────
 *   gate:l3 自身返回 { ok: true, violations }（不阻断语义在 hook 层成立，violations 供观测/人裁决）；
 *   而 DefaultHookRuntime.runHooks 的聚合语义是「violations 非空 → 整体 ok=false」（零契约变更前提
 *   下无法区分阻断/非阻断 violations）。因此编排层若要把 L3 当纯标志（不阻断流转），应把 gate:l3
 *   从阻断性 runHooks 判定里摘出（单独 runHooks 走监控路径），或按 violations 前缀（gate:l3）自行
 *   区分；与 gate:l1/l2 同挂在一个阻断判定里时按现有聚合语义视为可阻断。
 *
 * 注：本文件不 import plugin-runtime（AT-1 依赖边界：orc-gate 只允许 @dlc/contracts /
 * @dlc/contracts-internal），GateHook 接口是 plugin-runtime StageHook 的结构等价本地声明
 * （structural typing 兼容，provider 处直接赋给 StageHook[]）。
 */

import { CONTRACT_VERSION } from '@dlc/contracts';
import type { ArtifactRef, MetaHeader } from '@dlc/contracts';
import { runL1, isContractVersionCompatible } from './l1.js';
import { checkGitEngineeringCompleteness } from './git-schema.js';
import type { GitEngineeringCompletenessInput } from './git-schema.js';
import { createRuleBasedL3Evaluator } from './l3-rules.js';
import { mergeBasedOn } from './merge-config.js';
import type { L3EvaluationInput, L3Evaluator } from './types.js';

/** gate:l1 / gate:l2 / gate:l3 的 hook id（stage 配置 postHooks/prevHooks 按 id 引用） */
export const GATE_L1_HOOK_ID = 'gate:l1';
export const GATE_L2_HOOK_ID = 'gate:l2';
export const GATE_L3_HOOK_ID = 'gate:l3';

/**
 * 与 plugin-runtime hook-runtime 的 StageHook 结构等价（本地声明，避免 orc-gate → plugin-runtime
 * 的逆向依赖；AT-1 依赖边界：orc-gate 只允许 @dlc/contracts / @dlc/contracts-internal）。
 */
export interface GateHook {
  /** hook 唯一 id（'gate:l1' / 'gate:l2' / 'gate:l3'） */
  id: string;
  /** 挂载阶段：'pre' = 产物生成前（查前一阶段）；'post' = 产物生成后（门禁，可阻断） */
  phase: 'pre' | 'post';
  /** 执行一次门禁 hook：artifacts 为该阶段产物清单（string[]，视为产物内容/文档） */
  run(input: { stageId: string; artifacts: string[]; source?: string }): Promise<{ ok: boolean; violations: string[] }>;
}

/** createGateHooks 配置：每层可覆盖 phase（默认 'post'）；L2 可换规则集；L3 可换评估器 */
export interface GateHookOptions {
  /** gate:l1 配置（metaHeader 字段存在性校验） */
  l1?: { phase?: 'pre' | 'post' };
  /** gate:l2 配置（rules 默认 ['git-engineering-completeness']） */
  l2?: { phase?: 'pre' | 'post'; rules?: string[] };
  /** gate:l3 配置（evaluator 默认 l3-rules-v1 规则集评估器） */
  l3?: { phase?: 'pre' | 'post'; evaluator?: L3Evaluator };
}

/** gate:l1 检查的 metaHeader 字段（产物元信息头：type / stage / generated_at / contractVersion，契约#5） */
const L1_MARKER_KEYS = ['type', 'stage', 'generated_at', 'contractVersion'] as const;

/** RFC3339 date-time 形状（与 meta-header.schema.json 的 date-time format 同口径：T 分隔 + 时区） */
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:?\d{2})$/;

/** gate:l2 默认规则：git-engineering-completeness（缺 repo/branch/架构 schema 声明即违规，只严不松） */
const DEFAULT_L2_RULES = ['git-engineering-completeness'] as const;

/* ─────────────────────────── string[] → ArtifactRef 桥接（MVP） ─────────────────────────── */

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 非空字符串（undefined / 空串 → undefined） */
function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** ArtifactRef.type 是契约有限联合（req-doc/arch-doc/code/test-case/test-strategy/doc）；桥接值 cast（空串交 L1/L2 判违规） */
function artifactType(v: unknown): ArtifactRef['type'] {
  return (str(v) ?? '') as ArtifactRef['type'];
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * 解析文本行内的 `key: value` 头字段（产物元信息头格式：每行 key: value，支持半角/全角冒号）。
 * 返回字段表（key 保留原始大小写，如 contractVersion / generated_at）。
 */
function parseHeaderFields(text: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*[:：]\s*(.+)$/);
    if (m) fields[m[1]!.trim()] = m[2]!.trim();
  }
  return fields;
}

/** 解析 `based_on:` 标记值（JSON 对象 → 版本快照；解析失败/非对象 → 空快照，交规则判定） */
function parseBasedOn(raw: string | undefined): Record<string, string> {
  if (raw === undefined) return {};
  const parsed = tryParseJson(raw);
  if (isRecord(parsed)) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  }
  return {};
}

interface BridgedArtifact {
  ref: ArtifactRef;
  /** 文本是否为 JSON artifact（含 metaHeader 或 artifactId 顶层字段） */
  fromJson: boolean;
  /** JSON.parse 成功的原始对象（gate:l2 推导架构 schema / git 信息用；非 artifact 形状的 JSON 也保留） */
  raw?: Record<string, unknown>;
}

/**
 * 桥接：StageHook 的 artifacts 是 string[]（产物内容/文档）→ ArtifactRef。
 * - 文本能 JSON.parse 且形如 artifact（含 metaHeader 或 artifactId）→ 原样归一化（gate:l1 复用 runL1
 *   深校验；metaHeader 原样保留，缺字段交 runL1 判「缺失/非空」，只严不松，不注入空对象掩盖）；
 * - 否则按产物元信息头文本行（key: value）合成最小 ref（MVP 纯文本判定）。
 * 完整 ArtifactRef 级校验仍走现有 GateChain（applyResult），本桥接只服务可组装 gate hook。
 */
function bridgeArtifact(text: string, index: number): BridgedArtifact {
  const parsed = tryParseJson(text);
  if (isRecord(parsed) && (isRecord(parsed.metaHeader) || typeof parsed.artifactId === 'string')) {
    return { ref: normalizeJsonRef(parsed), fromJson: true, raw: parsed };
  }
  const fields = parseHeaderFields(text);
  const metaHeader: MetaHeader = {
    type: fields['type'] ?? '',
    stage: fields['stage'] ?? '',
    generated_at: fields['generated_at'] ?? '',
    contractVersion: fields['contractVersion'] ?? '',
    based_on: parseBasedOn(fields['based_on']),
  };
  const ref: ArtifactRef = {
    artifactId: fields['artifactId'] ?? fields['id'] ?? `text-${index}`,
    type: artifactType(fields['type']),
    stage: fields['stage'] ?? '',
    version: fields['version'] ?? 'v1',
    uri: fields['uri'] ?? '',
    checksum: fields['checksum'] ?? '',
    metaHeader,
  };
  return { ref, fromJson: false, raw: isRecord(parsed) ? parsed : undefined };
}

/**
 * JSON artifact 归一化：metaHeader 原样保留（不注入缺失字段，缺字段由 runL1 判违规，只严不松）；
 * 顶层非空字段缺失 → 空串/缺省，交 runL1「字段非空」判定。
 */
function normalizeJsonRef(obj: Record<string, unknown>): ArtifactRef {
  const rawMeta = isRecord(obj.metaHeader) ? obj.metaHeader : undefined;
  return {
    artifactId: str(obj.artifactId) ?? '',
    type: artifactType(obj.type),
    stage: str(obj.stage) ?? '',
    version: str(obj.version) ?? 'v1',
    uri: str(obj.uri) ?? '',
    checksum: str(obj.checksum) ?? '',
    metaHeader: (rawMeta ?? {}) as unknown as MetaHeader,
  };
}

/* ─────────────────────────── gate:l1 — L1 metaHeader 校验 ─────────────────────────── */

function createL1Hook(phase: 'pre' | 'post'): GateHook {
  return {
    id: GATE_L1_HOOK_ID,
    phase,
    run: async ({ stageId, artifacts }) => {
      const violations: string[] = [];
      for (const [i, text] of artifacts.entries()) {
        const { ref, fromJson } = bridgeArtifact(text ?? '', i);
        if (fromJson) {
          // JSON 产物 → 复用 l1 纯函数 runL1 全量校验（metaHeader schema + 基本字段非空 + 契约版本）
          const r = runL1([ref]);
          for (const e of r.errors) violations.push(`gate:l1: stage '${stageId}' 产物[${i}] L1: ${e}`);
          continue;
        }
        // 文本产物 → MVP 纯文本判定：metaHeader 字段存在性 + 契约版本兼容（G-12）+ generated_at 可解析
        const fields = parseHeaderFields(text ?? '');
        for (const key of L1_MARKER_KEYS) {
          if (fields[key] === undefined) {
            violations.push(
              `gate:l1: stage '${stageId}' 产物[${i}] 缺少 metaHeader 字段 '${key}'（产物元信息头需含 type/stage/generated_at/contractVersion）`,
            );
          }
        }
        if (fields['contractVersion'] !== undefined && !isContractVersionCompatible(fields['contractVersion']!)) {
          violations.push(
            `gate:l1: stage '${stageId}' 产物[${i}] 契约版本 '${fields['contractVersion']}' 与当前 ${CONTRACT_VERSION} 不兼容`,
          );
        }
        if (fields['generated_at'] !== undefined && !DATE_TIME_RE.test(fields['generated_at']!)) {
          violations.push(
            `gate:l1: stage '${stageId}' 产物[${i}] generated_at '${fields['generated_at']}' 非法 date-time`,
          );
        }
      }
      return { ok: violations.length === 0, violations };
    },
  };
}

/* ─────────────────────────── gate:l2 — L2 规则（string[] 级可判定子集） ─────────────────────────── */

/** 拆规则字符串：'required-artifact-types:req-doc,arch-doc' → ['required-artifact-types', 'req-doc,arch-doc'] */
function splitRule(rule: string): [string, string | undefined] {
  const idx = rule.indexOf(':');
  if (idx === -1) return [rule, undefined];
  return [rule.slice(0, idx), rule.slice(idx + 1)];
}

/**
 * 从桥接产物推导 git-engineering-completeness 输入（缺口⑨ 的 string[] 级可判定子集）：
 * - 架构 schema 声明：文本含 `architecture-schema:` / `arch-schema:` 标记，或 JSON 产物含
 *   repo/branch 顶层字段（ArchitectureSchema 形状）；
 * - repo/branch：文本 `repo:` / `branch:` 标记，或 JSON 产物顶层字段；
 * - 任一 git 信息声明（含仅 repo 或仅 branch）→ 视为已声明工程 git（缺项逐条违规）；
 *   全无声明 → 缺架构 schema 声明违规（由 checkGitEngineeringCompleteness 判定）。
 */
function deriveGitInput(bridged: BridgedArtifact[], texts: string[]): GitEngineeringCompletenessInput {
  let schema: unknown;
  let repo: string | undefined;
  let branch: string | undefined;
  let declared = false;
  for (let i = 0; i < bridged.length; i++) {
    const b = bridged[i]!;
    const fields = parseHeaderFields(texts[i] ?? '');
    const schemaMarker = fields['architecture-schema'] ?? fields['arch-schema'];
    if (schemaMarker !== undefined) {
      declared = true;
      const parsed = tryParseJson(schemaMarker);
      if (isRecord(parsed)) schema = parsed;
    }
    repo = repo ?? fields['repo'];
    branch = branch ?? fields['branch'];
    if (b.raw !== undefined && (str(b.raw.repo) !== undefined || str(b.raw.branch) !== undefined)) {
      declared = true;
      schema = b.raw;
      repo = repo ?? str(b.raw.repo);
      branch = branch ?? str(b.raw.branch);
    }
  }
  if (!declared && (repo !== undefined || branch !== undefined)) declared = true;
  return { schema, repo, branch, hasArchitectureSchema: declared };
}

function createL2Hook(phase: 'pre' | 'post', rules: string[]): GateHook {
  return {
    id: GATE_L2_HOOK_ID,
    phase,
    run: async ({ stageId, artifacts }) => {
      const violations: string[] = [];
      const texts = artifacts.map((t) => t ?? '');
      const bridged = texts.map((t, i) => bridgeArtifact(t, i));

      for (const rule of rules) {
        const [id, param] = splitRule(rule);
        switch (id) {
          case 'required-artifact-types': {
            const types = (param ?? '')
              .split(',')
              .map((t) => t.trim())
              .filter((t) => t.length > 0);
            if (types.length === 0) {
              violations.push(`gate:l2: stage '${stageId}' 规则 '${rule}': 缺少参数（必需产物类型列表）`);
              break;
            }
            // 与 runL2 同口径：按产物 type 集合判定必需类型齐备（string[] 级可判定子集）
            const present = new Set<string>(bridged.map((b) => b.ref.type));
            for (const t of types) {
              if (!present.has(t)) violations.push(`gate:l2: stage '${stageId}' 缺少必需产物类型 '${t}'`);
            }
            break;
          }
          case 'git-engineering-completeness': {
            // 复用 l2 纯函数 checkGitEngineeringCompleteness（缺口⑨）；
            // ':report-only' 参数的软标记（缺架构 schema 声明仅 flag）语义属 flag 通道（gate:l3 /
            // GateChain 承担），hook 层只有 ok/violations，一律严格判定（违规 → violations → 可阻断）。
            const gitInput = deriveGitInput(bridged, texts);
            const git = checkGitEngineeringCompleteness(gitInput);
            for (const v of git.violations) {
              violations.push(`gate:l2: stage '${stageId}' ${v.message}`);
            }
            break;
          }
          default:
            violations.push(`gate:l2: stage '${stageId}' 未知 L2 规则 '${rule}'（门禁只严不松，拒绝静默降严）`);
        }
      }

      return { ok: violations.length === 0, violations };
    },
  };
}

/* ─────────────────────────── gate:l3 — L3 评估（只标记不阻断） ─────────────────────────── */

function createL3Hook(phase: 'pre' | 'post', evaluator: L3Evaluator): GateHook {
  return {
    id: GATE_L3_HOOK_ID,
    phase,
    run: async ({ stageId, artifacts }) => {
      const texts = artifacts.map((t) => t ?? '');
      const refs = texts.map((t, i) => bridgeArtifact(t, i).ref);
      const input: L3EvaluationInput = {
        evaluatorRef: GATE_L3_HOOK_ID,
        artifacts: refs,
        // 汇总桥接产物的 based_on 版本快照（traceability-gap / hardcoded-secret 规则判定的可见面）
        basedOn: mergeBasedOn(refs),
        // MVP：hook 不携带上游 ArtifactRef（完整上游对照 + evidence 走 GateChain/applyResult）
        stageInputs: [],
        projectId: stageId,
        stageId,
        traceId: stageId,
      };
      const evaluation = await evaluator.evaluate(input);
      const violations = evaluation.flagged
        ? [`gate:l3: stage '${stageId}' L3 风险标记（只标记不阻断）: ${evaluation.reasoning}`]
        : [];
      // L3 = LLM 标志门禁：ok 恒 true（不阻断），violations 标记风险供人裁决。
      // 注意：DefaultHookRuntime.runHooks 按「violations 非空 → 整体 ok=false」聚合（见文件头边界说明）。
      return { ok: true, violations };
    },
  };
}

/* ─────────────────────────── 工厂 + 默认实例 ─────────────────────────── */

/**
 * 创建三个门禁 hook（gate:l1 / gate:l2 / gate:l3）。
 * 每层 phase 默认 'post'，可经 options 指定 'pre'（「查前一阶段」即可作为 prev hook 挂在下阶段）。
 * 组装方式：stage 配置 postHooks: ['gate:l1','gate:l2'] 或 prevHooks: ['gate:l2']，由
 * DefaultHookRuntime（plugin-runtime hook-runtime seam）按 phase 统一调度执行。
 */
export function createGateHooks(options: GateHookOptions = {}): GateHook[] {
  return [
    createL1Hook(options.l1?.phase ?? 'post'),
    createL2Hook(options.l2?.phase ?? 'post', options.l2?.rules ?? [...DEFAULT_L2_RULES]),
    createL3Hook(options.l3?.phase ?? 'post', options.l3?.evaluator ?? createRuleBasedL3Evaluator()),
  ];
}

/** 默认门禁 hook 实例（phase 全 'post'，L2 默认规则 git-engineering-completeness，L3 默认 l3-rules-v1 规则集） */
export const gateHooks: GateHook[] = createGateHooks();
