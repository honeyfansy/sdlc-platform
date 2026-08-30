/**
 * failureModesConsumer — 失败模式库 seam 三件套之三：Consumer（插件）。
 *
 * 通过静态元数据 `inject: ['failureModes']` 声明依赖：fiber 会等到
 * `ctx.failureModes` 可用（Provider 注册完成）才启动。apply 里演示
 * 「失败模式沉淀 + 对策可查」（Runbook 语义：先查库，再动手）：
 *   1) record('GATE_L2_OPA') —— 沉淀一条**新**失败模式（seen=1）；
 *   2) record 同 code 再命中 —— seen 累加（1→2），lastSeen 刷新；
 *   3) record('OPENHANDS_STUCK') —— 命中预置种子，seen 累加（3→4），
 *      证明「新失败与历史经验共用同一本手册」；
 *   4) get(code) 回读 —— 直接拿到 reason + mitigation（对策可查，不重复试错）；
 *   5) list() 打印全部（预置种子 + 新记录，按 seen 降序）—— 即 4.4 双周汇总
 *      「top 失败模式」的排序口径：高频失败优先生成优化建议 → 人工批准 → 改规则。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'

export const failureModesConsumer: Plugin.Object = {
  name: 'failure-modes-consumer',
  inject: ['failureModes'],
  async apply(ctx: Context) {
    const store = ctx.failureModes

    // 0) Provider 自报标识（可追溯性）
    console.log(`[failure-modes-consumer] ctx.failureModes provider: ${store.providerName()}`)

    // 1) 沉淀一条新失败模式（GATE_L2_OPA：真实落地由 observability failure 事件自动调用）
    const first = store.record(
      'GATE_L2_OPA',
      'L2 规则引擎（OPA/grep 实时规则）命中违规，产物被 gate 拦下',
      '按违规规则修复产物后重跑 L2；规则本身有误则走 4.4 闭环人工批准后改规则',
    )
    console.log(`[failure-modes-consumer] record('GATE_L2_OPA') -> seen=${first.seen} lastSeen=${first.lastSeen}`)

    // 2) 同一 code 再次命中：seen 累加（1→2）、lastSeen 刷新 —— 高频失败可度量
    const second = store.record('GATE_L2_OPA', 'L2 规则引擎命中违规，产物被 gate 拦下（第二次）')
    console.log(`[failure-modes-consumer] record('GATE_L2_OPA') 再次命中 -> seen=${second.seen}（累加）`)

    // 3) 命中预置种子 OPENHANDS_STUCK：seen 3→4，证明新失败与历史经验同库累计
    const seeded = store.record(
      'OPENHANDS_STUCK',
      'agent 卡住（同一步骤反复执行 / 长时间无进展）',
      '检查 max_iterations / stuck_detection 配置；调大迭代上限或启用卡住检测后重跑',
    )
    console.log(`[failure-modes-consumer] record('OPENHANDS_STUCK') 命中种子 -> seen=${seeded.seen}（3→4 累加）`)

    // 4) get(code) 回读：直接拿到 reason + mitigation（对策可查，先查库再动手）
    const readBack = store.get('GATE_L2_OPA')
    console.log(`[failure-modes-consumer] get('GATE_L2_OPA') -> reason=${readBack?.reason}`)
    console.log(`[failure-modes-consumer]   mitigation=${readBack?.mitigation}`)

    // 5) list() 打印全部（预置种子 + 新记录），按 seen 降序 —— 4.4 双周汇总的 top 口径
    console.log('[failure-modes-consumer] list()（按 seen 降序，双周汇总 top 失败模式口径）：')
    for (const mode of [...store.list()].sort((a, b) => b.seen - a.seen)) {
      console.log(
        `[failure-modes-consumer]   ${mode.code.padEnd(20)} seen=${String(mode.seen).padStart(2)} lastSeen=${mode.lastSeen}`,
      )
      console.log(`[failure-modes-consumer]     reason: ${mode.reason}`)
      console.log(`[failure-modes-consumer]     mitigation: ${mode.mitigation}`)
    }

    console.log('[failure-modes-consumer] ok')
  },
}

export default failureModesConsumer
