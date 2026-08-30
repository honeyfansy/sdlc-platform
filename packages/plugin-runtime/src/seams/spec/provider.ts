/**
 * MemorySpecStore — Spec 三件套 seam 三件套之二：Provider（实现类）。
 *
 * 内存 Map 存储：加载即注册 `ctx.specs`，构造时预置一条 requirement spec
 * （用户故事示例「作为用户，我希望…以便…」），作为血缘链的根种子。
 *
 * Provider name = 'memory-specs'（经 `providerName()` 自报，与
 * seams/{dev-profile,stage-orchestration,execution,ai-capability,gate-l3} 同约定）：
 * 作为 Service 子类插件加载（patch 里 loader entry 的 name 指向本文件），fiber
 * 卸载时自动撤销注册。
 *
 * ── 实现要点 ──────────────────────────────────────────────────────────────
 * - id 生成：按 kind 独立自增（requirement-001 / design-001 / acceptance-001），
 *   血缘链输出可读、稳定；
 * - create：初始 status='draft'、无 basedOn（血缘由 update 挂接，见 consumer.ts）；
 * - update：「只严不松」——未知 id 抛错；basedOn 里的上游 id 必须已存在（血缘
 *   必须可解析，防静默断链）；kind 不可变更（三件套类型是 spec 的身份）；id
 *   不可被 patch 覆盖；updatedAt 自动刷新为当前时间；
 * - list(kind?)：省略 kind 列全部，传 kind 只列该种类。
 *
 * ── 真实落地（内存 → orc-config / org 需求）───────────────────────────────
 * 本实现是骨架示范。真实落地把 Map 换成 OpenSpec specs/changes/archive 三区
 * 存储（versioned spec 落 archive），创建/更新/批准经 orc-config 配置化生命周期，
 * grill-me 澄清回合接 orc-human 人工确认流——Definition / Consumer 零改动，
 * 只替换本 Provider（见 definition.ts 文件头「真实落地」段落）。
 */
import { Context } from '@deepseek-ai/cordis'
import { SpecStore, type Spec, type SpecKind } from './definition.js'

/** 预置种子：血缘链根的 requirement 示例（grill-me 澄清前的初始用户故事形态）。 */
const presetRequirement = {
  kind: 'requirement' as const,
  title: '用户故事示例：查看工单处理进度',
  content:
    '作为用户，我希望查看工单的处理进度，以便及时跟进并预估完成时间。' +
    '（示例内容，真实落地经 grill-me 澄清收敛为结构化需求）',
}

export class MemorySpecStore extends SpecStore {
  /** key = spec id；value = 完整 spec（含 kind / status / basedOn / updatedAt）。 */
  private readonly specs = new Map<string, Spec>()
  /** 每 kind 独立自增序号（requirement-001 / design-001 / acceptance-001）。 */
  private readonly nextSeq: Record<SpecKind, number> = {
    requirement: 1,
    design: 1,
    acceptance: 1,
  }

  constructor(ctx: Context) {
    super(ctx)
    // 预置一条 requirement spec：作为血缘链根种子（grill-me 澄清 / OpenSpec
    // specs 区在真实落地时接管这条内容的生成与演进）。
    this.create(presetRequirement.kind, presetRequirement.title, presetRequirement.content)
  }

  /** Provider 自报标识：memory-specs（与 seams/* 的 providerName 约定一致）。 */
  override providerName(): string {
    return 'memory-specs'
  }

  override create(kind: SpecKind, title: string, content: string): Spec {
    const seq = this.nextSeq[kind]
    this.nextSeq[kind] = seq + 1
    const spec: Spec = {
      id: `${kind}-${String(seq).padStart(3, '0')}`,
      kind,
      title,
      content,
      status: 'draft',
      updatedAt: new Date().toISOString(),
    }
    this.specs.set(spec.id, spec)
    return spec
  }

  override get(id: string): Spec | undefined {
    return this.specs.get(id)
  }

  override update(id: string, patch: Partial<Spec>): Spec {
    const existing = this.specs.get(id)
    if (existing === undefined) {
      // 只严不松：未知 id 抛错（不能静默无操作），与 dev-profile.checkLint 的失败口径一致。
      throw new Error(
        `spec not found: '${id}' (existing: ${[...this.specs.keys()].join(', ') || 'none'})`,
      )
    }
    if (patch.kind !== undefined && patch.kind !== existing.kind) {
      // kind 是 spec 的身份（三件套类型），不允许变更。
      throw new Error(`spec kind is immutable: '${id}' cannot change '${existing.kind}' → '${patch.kind}'`)
    }
    if (patch.basedOn !== undefined) {
      for (const upstream of patch.basedOn) {
        if (!this.specs.has(upstream)) {
          // 血缘必须可解析：上游不存在即断链，拒绝写入（只严不松）。
          throw new Error(`spec.basedOn references missing spec: '${upstream}' (id='${id}')`)
        }
        if (upstream === id) {
          throw new Error(`spec.basedOn cannot reference itself: '${id}'`)
        }
      }
    }
    const updated: Spec = {
      ...existing,
      ...patch,
      id, // id 不可被 patch 覆盖（不可变）
      kind: existing.kind, // kind 不可变更（上面已校验）
      updatedAt: new Date().toISOString(),
    }
    this.specs.set(id, updated)
    return updated
  }

  override list(kind?: SpecKind): Spec[] {
    const all = [...this.specs.values()]
    return kind === undefined ? all : all.filter((spec) => spec.kind === kind)
  }
}

export default MemorySpecStore
