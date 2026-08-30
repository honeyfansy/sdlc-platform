/**
 * FailureModeStore — 失败模式库（Failure Mode Library）seam 的 Definition（抽象 Service 子类）。
 *
 * seam 三件套之一：Definition 只声明 `ctx.failureModes` 的接口契约，不携带任何实现。
 * Provider（实现类，见 provider.ts）加载即注册 `ctx.failureModes`；Consumer（consumer.ts）
 * 通过 `inject: ['failureModes']` 依赖就绪后使用。替换 Provider = patch 里换一行 name，
 * Definition 与 Consumer 零改动。
 *
 * ── 失败模式库 = 附录式经验沉淀（Runbook）───────────────────────────────────
 * 每次排查「为什么会失败」得到的结论（code / reason / mitigation）不随聊天记录
 * 蒸发，而是沉淀为一条可寻址、可累计、可查询的失败模式：下次再撞上同一 code，
 * record() 累加 seen、刷新 lastSeen，排查者直接 get(code) 拿到对历史对策
 * （Runbook 语义：先查库，再动手）。
 *
 * 使用场景（与 4.4 学习闭环衔接）：
 *   1) 排查：agent / 流水线 / gate 失败时按 code 查库取对策，避免重复试错；
 *   2) 学习闭环（4.4 双周汇总 → 优化建议 → 人工批准 → 改规则）：双周汇总
 *      按 seen 排序 top 失败模式 → 生成优化建议（如「OPENHANDS_STUCK 高频，
 *      建议调大 max_iterations / 启用 stuck_detection」）→ 人工批准 → 改规则
 *      门禁 / 改 prompt / 改 Provider 配置；本库是这条闭环的**事实底座**，
 *      建议的产生与批准在 4.4 编排层完成，本 seam 只负责沉淀与查询；
 *   3) 附录式（appendix-style）：失败模式不内联进任何业务代码，而是作为
 *      独立可枚举的经验附录存在——list() 即手册，供人读也可供机器聚合。
 *
 * 真实落地：Provider 从「内存 Map」换成 observability 的 failure 事件订阅——
 * 失败发生时由 observability 自动 record(code, reason)（不靠人工登记），
 * 存储落盘（JSON / SQLite / 指标库）支持跨进程累计；Definition / Consumer 零改动。
 *
 * `providerName(): string`：Provider 自报标识（如 'memory-failure-modes'），用于日志与
 * 可追溯性。注：不能叫 `name()` —— vendored cordis 的 `Service` 基类已声明并赋值
 * `name: string`（`super(ctx,'failureModes')` 时 `this.name='failureModes'`），同名方法
 * 运行期被自有属性遮蔽、类型期触发 TS2416，故用 `providerName()`（约定与
 * seams/{dev-profile,spec,execution,ai-capability,gate-l3} 一致）。
 */
import { Context, Service } from '@deepseek-ai/cordis'

/** 一条失败模式（Runbook 条目）：code 寻址、reason 解释、mitigation 对策、seen/lastSeen 统计。 */
export interface FailureMode {
  /** 失败模式唯一 code（寻址键，如 'OPENHANDS_STUCK' / 'GATE_L1_META'）。 */
  code: string
  /** 失败原因（人读解释：为什么发生、什么条件下触发）。 */
  reason: string
  /** 对策 / 修复建议（排查时直接可执行的 Runbook 条目）。 */
  mitigation: string
  /** 累计命中次数（record 同一 code 累加；双周汇总按 seen 排序取 top）。 */
  seen: number
  /** 最近一次命中的 ISO 时间戳（可追溯性）。 */
  lastSeen: string
}

/** 类型化 `ctx.failureModes` 访问（TS 声明合并）。 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    failureModes: FailureModeStore
  }
}

/** 失败模式库 seam 的实现契约：沉淀（record）/ 查询（get）/ 枚举（list）/ 自报标识。 */
export abstract class FailureModeStore extends Service {
  constructor(ctx: Context) {
    super(ctx, 'failureModes')
  }

  /**
   * 沉淀一条失败模式（记录或累加）：同一 code 已存在 → seen +1、lastSeen 刷新、
   * mitigation 保留最近一次（新记录可覆盖旧对策）；不存在 → 新建 seen=1。
   * 返回落库后的完整 FailureMode。mitigation 缺省时回退到既有值或空串。
   */
  abstract record(code: string, reason: string, mitigation?: string): FailureMode

  /** 按 code 读取失败模式；未知 code 返回 undefined（不抛错，供调用方降级）。 */
  abstract get(code: string): FailureMode | undefined

  /** 列出全部失败模式（含预置种子；调用方可按 seen 排序做双周 top 汇总）。 */
  abstract list(): FailureMode[]

  /** Provider 自报标识（如 'memory-failure-modes'），用于日志与可追溯性。 */
  abstract providerName(): string
}
