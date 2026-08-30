/**
 * HookRuntime — 「hook 执行」seam 的 Definition（抽象 Service 子类）。
 *
 * seam 三件套之一：Definition 只声明 `ctx.hooks` 的接口契约，不携带任何实现。
 * Provider（实现类，见 provider.ts）加载即注册 `ctx.hooks`；Consumer（consumer.ts）
 * 通过 `inject: ['hooks']` 依赖就绪后使用。替换 Provider = patch 里换一行 name，
 * Definition 与 Consumer 零改动。
 *
 * ── 这是 contracts `prevHooks` / `postHooks` 字段的运行时执行器 ──────────────
 * contracts 的 StageConfig（packages/contracts 生成的 StageConfig）新增了
 * `prevHooks?: string[]`（产物生成前：拉上游产物/准备 workspace/注入上下文）与
 * `postHooks?: string[]`（产物生成后：门禁/规范/lint/覆盖率，可阻断）。本 seam 把
 * 这两个**声明字段**变成**可实际执行的确定性门禁**：hook 按 id 注册到运行时注册表
 * （每个 hook 自报 phase: 'pre' | 'post'），调用方（编排层）按 phase 统一调度
 * `runHooks(phase, stageId, input)` —— 是系统级能力，而不是塞进 agent 的 prompt。
 *
 * 真实落地时（见 provider.ts 文件头）：
 *   - orc-flow 的 runStage 在产物生成前跑 pre hooks（`runHooks('pre', ...)`）、
 *     生成后跑 post hooks（`runHooks('post', ...)`）；任一 hook 不 ok → 阶段可阻断
 *     （StageResult.status = 'GATE_BLOCKED'）；
 *   - hook 实现可接 dev-profile 的 checkLint（确定性 lint）、eslint 适配器、
 *     覆盖率门禁（coverage:floor-80）等确定性门禁，不依赖 LLM；
 *   - 本 seam 与 stage-orchestration seam 的 prevHooks/postHooks 骨架示范互为补充：
 *     那边把 hook 声明挂在阶段配置里（由编排运行时统一执行 runPostHooks），
 *     这边把 hook **执行器**独立成 seam（阶段与 hook 的绑定由编排层完成）。
 *
 * `providerName(): string`：Provider 自报标识（如 'default-hooks'），用于日志与
 * 可追溯性。注：不能叫 `name()` —— vendored cordis 的 `Service` 基类已声明并赋值
 * `name: string`（`super(ctx,'hooks')` 时 `this.name='hooks'`），同名方法运行期被
 * 自有属性遮蔽、类型期触发 TS2416，故用 `providerName()`（约定与 seams/
 * {dev-profile,execution,ai-capability,gate-l3,stage-orchestration} 一致）。
 */
import { Context, Service } from '@deepseek-ai/cordis'

/**
 * 单个系统级 hook（prev 前置 / post 后置门禁）：按 id + phase 注册到运行时，由
 * 运行时按 phase 统一调度执行，而非写死在某个 agent 的 prompt 里。
 * run 返回确定性结果：ok = 零违规；violations = 违规明细（hookId: 说明）。
 * 同一 hook id 在同一输入下必然返回同一结果（确定性，不依赖 LLM）。
 */
export interface StageHook {
  /** hook 唯一 id（如 'pre:upstream-artifacts' / 'lint:no-console' / 'coverage:floor-80'）。 */
  id: string
  /** hook 所属阶段：'pre' = 产物生成前执行（前置检查）；'post' = 产物生成后执行（门禁，可阻断）。 */
  phase: 'pre' | 'post'
  /** 执行一次 hook：stageId 命名单个阶段，artifacts 为该阶段当前产物清单，source 为可选源码（如 lint 检查对象）。 */
  run(input: { stageId: string; artifacts: string[]; source?: string }): Promise<{ ok: boolean; violations: string[] }>
}

/** 类型化 `ctx.hooks` 访问（TS 声明合并）。 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    hooks: HookRuntime
  }
}

/** HookRuntime seam 的实现契约：注册 / 列出 / 按 phase 执行（prev + post 门禁）。 */
export abstract class HookRuntime extends Service {
  constructor(ctx: Context) {
    super(ctx, 'hooks')
  }

  /** Provider 自报标识（如 'default-hooks'），用于日志与可追溯性。 */
  abstract providerName(): string

  /** 注册一个系统级 hook（prev/post 共用注册表）；id 冲突由实现方抛错（只严不松，防静默覆盖）。 */
  abstract register(hook: StageHook): void

  /**
   * 按 phase 执行该阶段下的全部 hook 并汇总 violations（系统级，与 agent 无关）：
   * - 执行给定 phase 的所有已注册 hook（按注册顺序），任一 hook 返回 ok=false
   *   或产生 violations → 整体 ok=false（可阻断）；
   * - 未注册该 phase 的任何 hook → 空 violations、ok=true（无门禁即放行，由
   *   编排层的阶段配置决定该阶段是否需要门禁）。
   */
  abstract runHooks(
    phase: 'pre' | 'post',
    stageId: string,
    input: { artifacts: string[]; source?: string },
  ): Promise<{ ok: boolean; violations: string[] }>

  /** 列出当前注册的全部 hook（含 id 与 phase）。 */
  abstract list(): StageHook[]
}
