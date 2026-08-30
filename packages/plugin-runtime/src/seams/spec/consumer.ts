/**
 * specConsumer — Spec 三件套 seam 三件套之三：Consumer（插件）。
 *
 * 通过静态元数据 `inject: ['specs']` 声明依赖：fiber 会等到 `ctx.specs` 可用
 * （Provider 注册完成）才启动。apply 里演示 **三区版本化机制 + 生命周期 + 三件套
 * 模板**（步骤 ①-⑨）：
 *   ① create('requirement') —— 新需求落 **changes/ 区**（draft, v1, 带 changeId）；
 *   ② update() —— 产生新版本 v2，**旧版 v1 进 archive/ 区**（每次 update 都版本化）；
 *   ③ approve() —— changes/ → **specs/ 区**，status → approved（人工批准缝合点）；
 *   ④ listVersions() —— 打印 v1（archive/ 历史版）+ v2（specs/ 当前有效版）；
 *   ⑤ 补齐三件套：create design + acceptance（changes/ 区草稿，update 挂 basedOn
 *      血缘；design 顺带 draft → ready）；
 *   ⑥ listChanges() —— 打印 changes/ 区待批准草稿（design=ready、acceptance=draft）；
 *   ⑦ list() —— specs/ 区当前有效 spec（draft/ready 不计入，三区职责分离）；
 *   ⑧ 血缘链：acceptance → design → requirement（get() 跨三区解析，链 = Req→Design→Acceptance）；
 *   ⑨ getTemplate() —— 三件套模板结构骨架（Req/Design/Acceptance 各一份）。
 *
 * 生命周期 = draft（changes/）→ ready（changes/）→ approved（specs/）；approve 是
 * 草稿进入 specs/ 区的唯一通道——对应 L2「阶段间仍由人工缝合」（Decision-Maker
 * 批准后才进入下一阶段）。
 *
 * 注：create(kind, title, content) 契约不带 basedOn 参数，血缘由 update() 挂接
 * ——这恰好演示了 update 的两种职责：血缘挂接 + status 流转（draft → ready）。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'
import { type SpecStore, type VersionedSpec } from './definition.js'

/** 沿 basedOn 从链尾回溯到链根（visited 防血缘环导致死循环；get() 跨三区解析）。 */
function bloodline(specs: SpecStore, id: string): VersionedSpec[] {
  const chain: VersionedSpec[] = []
  const visited = new Set<string>()
  let cursor: VersionedSpec | undefined = specs.get(id)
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

    // 0) Provider 自报标识 + 三区说明（可追溯性）
    console.log(`[spec-consumer] ctx.specs provider: ${specs.providerName()}（三区: specs/ 当前有效 · changes/ 变更中 · archive/ 历史版本）`)

    // ① create('requirement') —— changes/ 区草稿（draft, v1, 带 changeId；血缘链根）
    const reqChange = specs.create(
      'requirement',
      '查看工单处理进度',
      '作为用户，我希望查看工单的处理进度，以便及时跟进并预估完成时间。',
      '新建需求：用户故事（grill-me 澄清起点）',
    )
    const requirement = reqChange.spec
    console.log(`[spec-consumer] ① create('requirement') -> ${requirement.id} ${requirement.version} (status=${requirement.status}, change=${reqChange.changeId}) —— changes/ 区草稿`)

    // ② update —— 产生 v2，旧版 v1 进 archive/ 区（每次 update 都版本化）
    specs.update(requirement.id, {
      content:
        '作为用户，我希望查看工单的处理进度（含当前节点与预计完成时间），以便及时跟进并预估完成时间。（v2：补充「当前节点」细节）',
    })
    console.log(`[spec-consumer] ② update('${requirement.id}') -> v2（旧版 v1 → archive/ 区，changes/ 区草稿换新快照）`)

    // ③ approve —— changes/ → specs/ 区，status → approved（人工批准缝合点）
    const approved = specs.approve(requirement.id)
    console.log(`[spec-consumer] ③ approve('${requirement.id}') -> status=${approved.status} ${approved.version}（changes/ → specs/ 区）`)

    // ④ listVersions —— 含 archive/ 区历史版：v1（历史）+ v2（当前有效）
    console.log('[spec-consumer] ④ listVersions（含 archive/ 历史版本）:')
    for (const v of specs.listVersions(requirement.id)) {
      const zone = v.archivedAt !== undefined ? 'archive/ 历史版' : 'specs/ 当前有效'
      console.log(`[spec-consumer]    ${v.id} ${v.version.padEnd(3)} ${zone} status=${v.status}${v.archivedAt !== undefined ? ` (archivedAt=${v.archivedAt})` : ''}`)
    }

    // ⑤ 补齐三件套：design + acceptance（changes/ 区草稿，update 挂血缘；design 顺带 draft→ready）
    const designChange = specs.create(
      'design',
      '工单进度查看 · 设计',
      '设计：工单状态机 + 进度查询接口 + 前端进度条渲染。',
      '新建设计：方案初稿',
    )
    specs.update(designChange.spec.id, {
      basedOn: [requirement.id],
      status: 'ready', // draft → ready（仍在 changes/ 区，待人工批准）
    })
    const acceptanceChange = specs.create(
      'acceptance',
      '工单进度查看 · 验收',
      '验收：给定进行中的工单，进度接口返回非空且与状态机一致；前端正确渲染进度条。',
      '新建验收：功能验收清单',
    )
    specs.update(acceptanceChange.spec.id, { basedOn: [designChange.spec.id] })
    console.log(`[spec-consumer] ⑤ create('design') -> ${designChange.spec.id} ${designChange.spec.version}→${specs.get(designChange.spec.id)?.version} (basedOn=[${specs.get(designChange.spec.id)?.basedOn?.join(', ')}], status=${specs.get(designChange.spec.id)?.status}) | create('acceptance') -> ${acceptanceChange.spec.id} ${acceptanceChange.spec.version}→${specs.get(acceptanceChange.spec.id)?.version} (basedOn=[${specs.get(acceptanceChange.spec.id)?.basedOn?.join(', ')}]) —— changes/ 区草稿`)

    // ⑥ listChanges —— changes/ 区待批准草稿（design=ready、acceptance=draft）
    console.log('[spec-consumer] ⑥ listChanges()（changes/ 区待批准草稿）:')
    for (const change of specs.listChanges()) {
      console.log(`[spec-consumer]    ${change.changeId} ${change.spec.id} ${change.spec.version} status=${change.spec.status} title=${change.spec.title} (summary: ${change.summary})`)
    }

    // ⑦ list() —— specs/ 区当前有效 spec（draft/ready 在 changes/ 区，不计入）
    const kinds = ['requirement', 'design', 'acceptance'] as const
    const counts = kinds.map((kind) => `${kind}=${specs.list(kind).length}`).join('  ')
    console.log(`[spec-consumer] ⑦ list() specs/ 区当前有效: ${counts}（design/acceptance 尚在 changes/ 区待批准）`)

    // ⑧ 血缘链：acceptance → design → requirement（get() 跨三区解析：链尾/链中在
    //    changes/ 区、链根在 specs/ 区）
    console.log('[spec-consumer] ⑧ 三件套血缘链（链尾 = 验收，链根 = 需求；跨三区解析）:')
    for (const spec of bloodline(specs, acceptanceChange.spec.id)) {
      console.log(
        `[spec-consumer]    ${spec.id.padEnd(16)} kind=${spec.kind.padEnd(11)} ${spec.version} status=${spec.status.padEnd(8)} title=${spec.title} (basedOn=${spec.basedOn?.join(', ') ?? '∅'})`,
      )
    }

    // ⑨ getTemplate —— 三件套模板结构骨架（Req/Design/Acceptance 各一份）
    console.log('[spec-consumer] ⑨ getTemplate()（三件套模板结构骨架）:')
    for (const kind of kinds) {
      const template = specs.getTemplate(kind)
      console.log(`[spec-consumer]    ${template.name}:`)
      for (const section of template.sections) {
        console.log(`[spec-consumer]      - ${section.title}：${section.guide}`)
      }
    }

    console.log('[spec-consumer] ok')
  },
}

export default specConsumer
