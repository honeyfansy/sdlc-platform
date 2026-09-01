/**
 * accessProfileConsumer — 阶段接入深度四态 seam 三件套之三：Consumer（插件）。
 *
 * 通过静态元数据 `inject: ['accessProfile']` 声明依赖：fiber 会等到
 * `ctx.accessProfile` 可用（Provider 注册完成）才启动。apply 里演示三件事：
 *   1) list() —— 打印每阶段接入深度四态（跳过 / 人工 / AI辅助 / AI主导 + 档位 D0-D3），
 *      证明四态标注可声明、可枚举（WBS 4.2 阶段四态 + 档位阶梯）；
 *   2) 按 accessProfile 裁剪 —— 演示编排层裁剪语义：skip 阶段不跑（不创建执行体）、
 *      manual 阶段人工（AI 不介入，人工缝合点）、ai-assisted / ai-driven 阶段 AI 介入
 *      （ai-assisted 辅助人类决策、ai-driven 全权主导 + 人类验证），裁剪后得到
 *      「实际运行范围」；
 *   3) get() / set() —— 单阶段查询与动态调整（编排层可在运行中改写某阶段接入深度）。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'
import type { AccessMode } from './definition.js'

/** 四态 → 中文标签（WBS 4.2 阶段四态：跳过 / 人工 / AI辅助 / AI主导）。 */
const MODE_LABEL: Record<AccessMode, string> = {
  skip: '跳过',
  manual: '人工',
  'ai-assisted': 'AI辅助',
  'ai-driven': 'AI主导',
}

export const accessProfileConsumer: Plugin.Object = {
  name: 'access-profile-consumer',
  inject: ['accessProfile'],
  async apply(ctx: Context) {
    const runtime = ctx.accessProfile

    // 0) Provider 自报标识（可追溯性）
    console.log(`[access-profile-consumer] ctx.accessProfile provider: ${runtime.providerName()}`)

    // 1) 每阶段四态标注（WBS 4.2 阶段四态 + 档位阶梯 D0-D3）
    console.log('[access-profile-consumer] 阶段接入深度四态（stageId | mode | tier | 中文）：')
    for (const entry of runtime.list()) {
      console.log(
        `[access-profile-consumer]   ${entry.stageId.padEnd(8)} ${entry.mode.padEnd(11)} tier=${entry.tier ?? '-'}  ${MODE_LABEL[entry.mode]}`,
      )
    }

    // 2) 按 accessProfile 裁剪运行范围（编排层语义）：
    //    skip 阶段不跑 / manual 阶段人工 / ai-assisted|ai-driven 阶段 AI 介入
    const pruned: string[] = []
    const manual: string[] = []
    const aiInvolved: string[] = []
    for (const entry of runtime.list()) {
      if (entry.mode === 'skip') pruned.push(entry.stageId)
      else if (entry.mode === 'manual') manual.push(entry.stageId)
      else aiInvolved.push(entry.stageId)
    }
    console.log(`[access-profile-consumer] 裁剪：skip 阶段不跑（裁剪出运行范围）→ [${pruned.join(', ') || '∅'}]`)
    console.log(`[access-profile-consumer] 裁剪：manual 阶段人工（AI 不介入，人工缝合点）→ [${manual.join(', ') || '∅'}]`)
    console.log(`[access-profile-consumer] 裁剪：ai-assisted/ai-driven 阶段 AI 介入 → [${aiInvolved.join(', ') || '∅'}]`)
    const runScope = [...manual, ...aiInvolved]
    console.log(`[access-profile-consumer] 编排层运行范围（裁剪后实际执行）→ [${runScope.join(', ')}]`)

    // 3) get() 单阶段查询 + set() 动态调整（演示读写 API）
    const dev = runtime.get('develop')
    console.log(`[access-profile-consumer] get('develop') -> mode=${dev?.mode} tier=${dev?.tier ?? '-'}`)
    runtime.set({ stageId: 'test', mode: 'ai-assisted', tier: 'D2' })
    console.log(`[access-profile-consumer] set('test', ai-assisted) 后 get('test') -> mode=${runtime.get('test')?.mode}`)
    runtime.set({ stageId: 'test', mode: 'ai-driven', tier: 'D3' }) // 还原预置
    console.log(`[access-profile-consumer] 还原 set('test', ai-driven) 后 get('test') -> mode=${runtime.get('test')?.mode}`)

    console.log('[access-profile-consumer] ok')
  },
}

export default accessProfileConsumer
