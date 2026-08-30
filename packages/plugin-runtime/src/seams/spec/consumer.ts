/**
 * specConsumer — Spec 三件套 seam 三件套之三：Consumer（插件）。
 *
 * 通过静态元数据 `inject: ['specs']` 声明依赖：fiber 会等到 `ctx.specs` 可用
 * （Provider 注册完成）才启动。apply 里演示三件套生命周期，体现
 * 「Req → Design → Acceptance 三件套 + basedOn 血缘」：
 *   1) create('requirement') —— 新建需求（三件套血缘链根，用户故事形态）；
 *   2) create('design') + update(basedOn=requirement) —— 设计基于需求；
 *   3) create('acceptance') + update(basedOn=design) —— 验收基于设计；
 *   4) 打印血缘链：从 acceptance 沿 basedOn 回溯 requirement
 *      （get(id) 逐跳解析，链 = Req→Design→Acceptance）；
 *   5) status 流转演示：draft → ready → approved（人工批准后才进入下一阶段，
 *      L2「阶段间由人工缝合」，update() 承担状态推进）；
 *   6) list() 各 kind 数量（含 provider 预置的 1 条 requirement 种子）。
 *
 * 注：create(kind, title, content) 契约不带 basedOn 参数，血缘由 update() 挂接
 * ——这恰好演示了 update 的两种职责：血缘挂接 + status 流转。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'
import { type Spec, type SpecStore } from './definition.js'

/** 沿 basedOn 从链尾回溯到链根（visited 防血缘环导致死循环）。 */
function bloodline(specs: SpecStore, id: string): Spec[] {
  const chain: Spec[] = []
  const visited = new Set<string>()
  let cursor: Spec | undefined = specs.get(id)
  while (cursor !== undefined) {
    if (visited.has(cursor.id)) break
    visited.add(cursor.id)
    chain.push(cursor)
    const upstreamId = cursor.basedOn?.[0]
    cursor = upstreamId !== undefined ? specs.get(upstreamId) : undefined
  }
  return chain
}

export const specConsumer: Plugin.Object = {
  name: 'spec-consumer',
  inject: ['specs'],
  async apply(ctx: Context) {
    const specs = ctx.specs

    // 0) Provider 自报标识（可追溯性）
    console.log(`[spec-consumer] ctx.specs provider: ${specs.providerName()}`)

    // 1) 三件套第 1 件 —— requirement（血缘链根：用户故事形态）
    const requirement = specs.create(
      'requirement',
      '查看工单处理进度',
      '作为用户，我希望查看工单的处理进度，以便及时跟进并预估完成时间。',
    )
    console.log(`[spec-consumer] create('requirement') -> ${requirement.id} (${requirement.status})`)

    // 2) 三件套第 2 件 —— design（基于 requirement：update 挂接血缘）
    const design = specs.create(
      'design',
      '工单进度查看 · 设计',
      '设计：工单状态机 + 进度查询接口 + 前端进度条渲染。',
    )
    specs.update(design.id, { basedOn: [requirement.id] })
    console.log(`[spec-consumer] create('design') -> ${design.id} (basedOn=[${specs.get(design.id)?.basedOn?.join(', ')}])`)

    // 3) 三件套第 3 件 —— acceptance（基于 design：update 挂接血缘）
    const acceptance = specs.create(
      'acceptance',
      '工单进度查看 · 验收',
      '验收：给定进行中的工单，进度接口返回非空且与状态机一致；前端正确渲染进度条。',
    )
    specs.update(acceptance.id, { basedOn: [design.id] })
    console.log(`[spec-consumer] create('acceptance') -> ${acceptance.id} (basedOn=[${specs.get(acceptance.id)?.basedOn?.join(', ')}])`)

    // 4) 血缘链：acceptance → design → requirement（get(id) 逐跳解析）
    console.log('[spec-consumer] 三件套血缘链（链尾 = 验收，链根 = 需求）：')
    for (const spec of bloodline(specs, acceptance.id)) {
      console.log(
        `[spec-consumer]   ${spec.id.padEnd(16)} kind=${spec.kind.padEnd(11)} title=${spec.title} (basedOn=${spec.basedOn?.join(', ') ?? '∅'})`,
      )
    }

    // 5) status 流转：draft → ready → approved（人工缝合点，update 推进状态）
    specs.update(requirement.id, { status: 'approved' })
    specs.update(design.id, { status: 'ready' })
    console.log(`[spec-consumer] status 流转: ${requirement.id} → ${specs.get(requirement.id)?.status} | ${design.id} → ${specs.get(design.id)?.status} | ${acceptance.id} → ${specs.get(acceptance.id)?.status}（人工批准后进入下一阶段）`)

    // 6) list() 各 kind 数量（含 provider 预置的 1 条 requirement 种子）
    const kinds = ['requirement', 'design', 'acceptance'] as const
    const counts = kinds.map((kind) => `${kind}=${specs.list(kind).length}`).join('  ')
    console.log(`[spec-consumer] list() 各 kind 数量: ${counts}（含 provider 预置 1 条 requirement 种子）`)

    console.log('[spec-consumer] ok')
  },
}

export default specConsumer
