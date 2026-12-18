/**
 * @dlc/api — 内存 HookRuntime（M-HOOK-01 接缝实现，B3 hook 注入）。
 *
 * 角色：StageConfig.prevHooks / postHooks 的运行时执行器。实现 contracts-internal 的
 * HookRuntime（runHooks 按 phase 统一调度），组合根（compose.ts）注入
 * flowEngineOptions.hookRuntime 后，orc-flow 的 runStage / transitionStage 在产物生成前
 * 跑 pre hooks、生成后跑 post hooks；任一 hook 不 ok → 阻断
 * （StageResult.status='GATE_BLOCKED'，failure.code=HOOK_PRE_BLOCKED / HOOK_POST_BLOCKED）。
 *
 * 预置 6 个确定性 hook（同一输入 → 同一违规列表，不依赖 LLM）：
 *   gate:l1  phase='post'  L1 metaHeader 校验（复用 @dlc/orc-gate gateHooks：文本须含
 *                          type/stage/generated_at/contractVersion + 契约版本兼容；JSON 走 runL1）
 *   gate:l2  phase='post'  L2 规则子集（默认 git-engineering-completeness：缺 repo/branch/
 *                          架构 schema 声明即违规，只严不松）
 *   gate:l3  phase='post'  L3 评估（l3-rules-v1 规则集，只标记不阻断：ok 恒 true、violations 恒空，
 *                          风险经 flags 通道供观测/人裁决 —— 与 gate-hook.ts 文件头边界说明一致）
 *   lint:no-console        phase='post'  源码/产物含 console.log 即违规（确定性 lint）
 *   coverage:floor-80      phase='post'  从 artifacts 解析 `coverage: NN%`，<80 或解析不到即违规
 *   pre:upstream-artifacts phase='pre'   artifacts 为空即违规「上游产物缺失」（前置检查，阻断启动）
 *
 * 选型说明（B3）：plugin-runtime 的 DefaultHookRuntime 是 Cordis Service 子类（构造需
 * Context，且 @dlc/api 未依赖 plugin-runtime）；本文件在组合根直接写一个实现
 * contracts-internal HookRuntime 的轻量内存执行器，门禁 hook 复用 orc-gate 的 gateHooks
 * （api 已依赖 @dlc/orc-gate），lint/coverage/pre:upstream 与 plugin-runtime provider.ts
 * 同口径内联 —— 最简路径，零新增依赖、零契约变更。
 */
import type { HookRuntime, HookRunResult } from '@dlc/contracts-internal';
import { gateHooks } from '@dlc/orc-gate';

/** 单个 hook（与 orc-gate GateHook / plugin-runtime StageHook 结构等价；run 返回可带额外字段）。 */
export interface StageHookLike {
  /** hook 唯一 id（如 'gate:l1' / 'lint:no-console' / 'pre:upstream-artifacts'）。 */
  id: string;
  /** 挂载阶段：'pre' = 产物生成前（前置检查）；'post' = 产物生成后（门禁，可阻断）。 */
  phase: 'pre' | 'post';
  /** 执行一次 hook：artifacts 为该阶段产物清单，source 为可选源码（如 lint 检查对象）。 */
  run(input: {
    stageId: string;
    artifacts: string[];
    source?: string;
  }): Promise<{ ok: boolean; violations: string[]; findings?: string[] }>;
}

/**
 * 内存 HookRuntime：Map 注册表（prev/post 共用），构造时预置 6 个确定性 hook；
 * runHooks 按 phase 过滤、按注册顺序逐个执行并汇总 violations（任一不 ok → 整体阻断）。
 */
export class InMemoryHookRuntime implements HookRuntime {
  private readonly hooks = new Map<string, StageHookLike>();

  constructor() {
    // 门禁 hook 化（缺口③）：L1/L2/L3 封装成可组装校验 hook（默认 phase='post'）。
    for (const hook of gateHooks) {
      this.register(hook);
    }
    // post 后置 lint 门禁：源码/产物含 console.log 即违规（确定性，不依赖 LLM）。
    this.register({
      id: 'lint:no-console',
      phase: 'post',
      run: async ({ stageId, artifacts, source }): Promise<{ ok: boolean; violations: string[] }> => {
        const violations: string[] = [];
        const re = /\bconsole\.(?:log|warn|error|info|debug)\b/g;
        // 优先扫描显式传入的 source（lint 对象）；未传则回退扫描产物内容（同样确定性）。
        const texts = source !== undefined ? [source] : artifacts;
        for (const text of texts) {
          let m: RegExpExecArray | null;
          while ((m = re.exec(text)) !== null) {
            violations.push(`lint:no-console: stage '${stageId}' 命中 '${m[0]}'（第 ${lineOf(text, m.index)} 行）`);
          }
        }
        return { ok: violations.length === 0, violations };
      },
    });
    // post 后置覆盖率门禁：从 artifacts 解析 `coverage: NN%`，<80 即违规；
    // 解析不到覆盖率数据同样违规（无法门禁就不能静默放行，L2「只严不松」）。
    this.register({
      id: 'coverage:floor-80',
      phase: 'post',
      run: async ({ stageId, artifacts }): Promise<{ ok: boolean; violations: string[] }> => {
        const coverage = extractCoverage(artifacts);
        if (coverage === undefined) {
          return {
            ok: false,
            violations: [
              `coverage:floor-80: stage '${stageId}' 产物中未找到覆盖率数据（期望形如 'coverage: 87%'），无法门禁（只严不松）`,
            ],
          };
        }
        if (coverage < 80) {
          return {
            ok: false,
            violations: [
              `coverage:floor-80: stage '${stageId}' 覆盖率 ${coverage}% < 下限 80%（L2 覆盖率门禁，可阻断）`,
            ],
          };
        }
        return { ok: true, violations: [] };
      },
    });
    // pre 前置检查：阶段开始前确认上游产物就位，空产物即违规「上游产物缺失」（可阻断启动）。
    this.register({
      id: 'pre:upstream-artifacts',
      phase: 'pre',
      run: async ({ stageId, artifacts }): Promise<{ ok: boolean; violations: string[] }> => {
        const nonEmpty = artifacts.filter((artifact) => artifact.trim().length > 0);
        if (nonEmpty.length === 0) {
          return {
            ok: false,
            violations: [`pre:upstream-artifacts: stage '${stageId}' 上游产物缺失（artifacts 为空），阻断阶段启动`],
          };
        }
        return { ok: true, violations: [] };
      },
    });
  }

  /** 注册一个系统级 hook（prev/post 共用注册表）；id 冲突抛错（只严不松，防静默覆盖）。 */
  register(hook: StageHookLike): void {
    if (this.hooks.has(hook.id)) {
      throw new Error(`hook already registered: ${hook.id}`);
    }
    this.hooks.set(hook.id, hook);
  }

  /** 注册或替换同 id hook（ADR-014 D3-3：团队检查项 UPSERT 时热更新）。 */
  registerOrReplace(hook: StageHookLike): void {
    this.hooks.set(hook.id, hook);
  }

  /** 注销 hook（不存在也无副作用）。 */
  unregister(id: string): boolean {
    return this.hooks.delete(id);
  }

  /** 列出当前注册的全部 hook（含 id 与 phase）。 */
  list(): StageHookLike[] {
    return [...this.hooks.values()];
  }

  /** 按 phase 执行 hook 并汇总 violations（任一不 ok → 整体 ok=false，可阻断）。
   *  ``hookIds`` 非空时只执行这些 id（StageConfig.prevHooks/postHooks 声明名单）；缺省执行该 phase 全部。 */
  async runHooks(
    phase: 'pre' | 'post',
    stageId: string,
    input: { artifacts: string[]; source?: string; hookIds?: string[] },
  ): Promise<HookRunResult> {
    const violations: string[] = [];
    const findings: string[] = [];
    const wanted =
      input.hookIds !== undefined && input.hookIds.length > 0
        ? new Set(input.hookIds)
        : null;
    // 按注册顺序执行该 phase 的 hook（Map 保持插入序）；wanted 非空时按 id 过滤。
    for (const hook of this.hooks.values()) {
      if (hook.phase !== phase) continue;
      if (wanted !== null && !wanted.has(hook.id)) continue;
      const result = await hook.run({ stageId, ...input });
      violations.push(...result.violations);
      if (result.findings !== undefined && result.findings.length > 0) findings.push(...result.findings);
    }
    return findings.length > 0 ? { ok: violations.length === 0, violations, findings } : { ok: violations.length === 0, violations };
  }
}

export default InMemoryHookRuntime;

/* ─────────────────────────── 确定性 hook 求值辅助 ─────────────────────────── */

/** 命中位置 → 行号（1-based）。 */
function lineOf(source: string, index: number): number {
  return source.slice(0, index).split('\n').length;
}

/**
 * 从产物清单提取覆盖率数值：扫描每条产物中形如 `coverage: 87%` / `coverage=87%` /
 * `coverage 87%` 的片段（大小写不敏感），取首个命中；无命中返回 undefined。
 */
function extractCoverage(artifacts: string[]): number | undefined {
  const re = /coverage[^0-9]*(\d+(?:\.\d+)?)\s*%/i;
  for (const artifact of artifacts) {
    const m = re.exec(artifact);
    if (m?.[1] !== undefined) {
      const value = Number(m[1]);
      if (Number.isFinite(value)) return value;
    }
  }
  return undefined;
}
