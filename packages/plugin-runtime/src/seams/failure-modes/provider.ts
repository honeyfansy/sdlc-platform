/**
 * MemoryFailureModeStore — 失败模式库 seam 三件套之二：Provider（实现类）。
 *
 * 内存 Map 存储：加载即注册 `ctx.failureModes`，构造时预置 2 条种子失败模式
 * （OPENHANDS_STUCK / GATE_L1_META），作为经验沉淀的起点——新失败从预置库
 * 出发，排查者先查库、再补新条目。
 *
 * Provider name = 'memory-failure-modes'（经 `providerName()` 自报，与
 * seams/{dev-profile,spec,execution,ai-capability,gate-l3} 同约定）：作为 Service
 * 子类插件加载（patch 里 loader entry 的 name 指向本文件），fiber 卸载时自动
 * 撤销注册。
 *
 * ── 实现要点 ──────────────────────────────────────────────────────────────
 * - record：同一 code 已存在 → seen +1、lastSeen 刷新、mitigation 保留最近一次
 *   （新记录可覆盖旧对策）；不存在 → 新建（seen=1）。reason 同样以最近一次为准
 *   （经验演进：同 code 的新解释覆盖旧解释，但对策始终可查）；
 * - get(code)：未知 code 返回 undefined（不抛错，供调用方降级）；
 * - list()：返回全部失败模式（预置种子 + 运行期新增），供 4.4 双周汇总按
 *   seen 排序取 top（消费者演示排序口径，见 consumer.ts）。
 *
 * ── 真实落地（内存 → observability 自动 record）────────────────────────────
 * 本实现是骨架示范。真实落地把 Map 换成持久化存储（JSON / SQLite / 指标库），
 * 并由 observability 的 failure 事件自动调用 record(code, reason)——失败发生时
 * 自动沉淀，不靠人工登记；Definition / Consumer 零改动，只替换本 Provider
 * （见 definition.ts 文件头「真实落地」段落）。
 */
import { Context } from '@deepseek-ai/cordis'
import { FailureModeStore, type FailureMode } from './definition.js'

/** 预置种子失败模式：常见于编排/门禁的 2 条高频失败（code 即寻址键）。 */
const presetFailureModes: FailureMode[] = [
  {
    code: 'OPENHANDS_STUCK',
    reason: 'agent 卡住（同一步骤反复执行 / 长时间无进展，常见于迭代超限或死循环）',
    mitigation: '检查 max_iterations / stuck_detection 配置；调大迭代上限或启用卡住检测后重跑',
    seen: 3,
    lastSeen: new Date('2025-08-01T10:00:00.000Z').toISOString(),
  },
  {
    code: 'GATE_L1_META',
    reason: '产物缺 metaHeader（type / stage / generated_at 前 3 行元信息头不完整）',
    mitigation: '补齐 based_on / contractVersion（产物元信息头契约：type/stage/generated_at 三行 + 血缘）',
    seen: 2,
    lastSeen: new Date('2025-08-05T14:30:00.000Z').toISOString(),
  },
]

export class MemoryFailureModeStore extends FailureModeStore {
  /** key = failure code；value = 完整失败模式（含 reason / mitigation / seen / lastSeen）。 */
  private readonly modes = new Map<string, FailureMode>()

  constructor(ctx: Context) {
    super(ctx)
    // 预置 2 条种子失败模式：经验沉淀的起点（真实落地由 observability failure
    // 事件接管新增，种子仍是「开箱即有对策可查」的底座）。
    for (const mode of presetFailureModes) {
      this.modes.set(mode.code, mode)
    }
  }

  /** Provider 自报标识：memory-failure-modes（与 seams/* 的 providerName 约定一致）。 */
  override providerName(): string {
    return 'memory-failure-modes'
  }

  override record(code: string, reason: string, mitigation?: string): FailureMode {
    const now = new Date().toISOString()
    const existing = this.modes.get(code)
    if (existing === undefined) {
      // 新失败模式：seen=1，mitigation 缺省为空串（后续 record 可补对策）。
      const created: FailureMode = {
        code,
        reason,
        mitigation: mitigation ?? '',
        seen: 1,
        lastSeen: now,
      }
      this.modes.set(code, created)
      return created
    }
    // 同 code 再次命中：seen +1、lastSeen 刷新、reason/mitigation 取最近一次
    // （经验演进：新解释/新对策覆盖旧值，但累计次数保留供双周 top 汇总）。
    const updated: FailureMode = {
      ...existing,
      reason,
      mitigation: mitigation ?? existing.mitigation,
      seen: existing.seen + 1,
      lastSeen: now,
    }
    this.modes.set(code, updated)
    return updated
  }

  override get(code: string): FailureMode | undefined {
    return this.modes.get(code)
  }

  override list(): FailureMode[] {
    return [...this.modes.values()]
  }
}

export default MemoryFailureModeStore
