/**
 * VersionedSpecStore — Spec 三件套 seam 三件套之二：Provider（实现类）。
 *
 * **三区版本化存储**（对应 OpenSpec specs/ changes/ archive/ 目录布局）：
 *   - specs/ 区  ↔  `specs` Map：当前有效 spec（每个 spec 一份最新版，status='approved'）；
 *   - changes/ 区 ↔  `changes` Map：变更中 spec（in-progress 草稿，按 changeId 寻址，
 *     draft → ready 都在此区）；
 *   - archive/ 区 ↔  `archive` Map：历史版本（每次 update 旧版进 archive，version
 *     递增 v1/v2/...，带 archivedAt 时间戳）。
 * 生命周期：create → changes/ 区 draft(v1)；update → 新版本留在原区、旧版进 archive；
 * approve → changes/ → specs/ 区、status='approved'（人工批准 = L2 阶段缝合点）。
 *
 * Provider name = 'versioned-specs'（经 `providerName()` 自报，与
 * seams/{dev-profile,stage-orchestration,execution,ai-capability,gate-l3} 同约定）：
 * 作为 Service 子类插件加载（patch 里 loader entry 的 name 指向本文件），fiber
 * 卸载时自动撤销注册。
 *
 * ── 实现要点 ──────────────────────────────────────────────────────────────
 * - id 生成：按 kind 独立自增（requirement-001 / design-001 / acceptance-001），
 *   血缘链输出可读、稳定；changeId 全局自增（change-001 / change-002 / ...）；
 * - 版本管理：每次 update 把当前版推进 archive（带 archivedAt）并写新版本
 *   （v1 → v2 → ...）；version 由 Provider 管理，调用方 patch 无法覆盖；
 * - 只严不松：未知 id / kind 变更 / basedOn 断链 / 自引用 / 直接改 specs/ 区
 *   approved spec 的 status / 重复批准，全部抛错而非静默（防静默断链与静默降严）；
 * - 三件套模板：构造时预置 requirement / design / acceptance 三份结构骨架
 *   （kind + 章节清单），getTemplate(kind) 取回。
 *
 * ── 真实落地（内存 → api 端点 + orc-human 澄清节点 + OpenSpec 三区持久化）────
 * 本实现把 OpenSpec 三区语义完整落地在内存（语义即真实形态），落盘只换介质：
 *   - **spec CRUD 走 api 端点**：create/get/update/approve/list 映射到 api 包的
 *     REST/gRPC 端点（本类的四个 Map 换成 api 客户端/仓储，契约不变）；
 *   - **grill-me 澄清接 orc-human 澄清节点**：requirement 的 content 经 grill-me
 *     式澄清问答（一次一问、附推荐答案）收敛为结构化需求，澄清回合经 orc-human
 *     人工确认流写入（每次澄清落一个新 version，旧版进 archive，全程可追溯）；
 *   - **OpenSpec 三区与本地三区对应**：specs/ changes/ archive/ + version/changeId
 *     与 OpenSpec 目录布局一一对应，把三个 Map 按 id/changeId 落盘即得 OpenSpec
 *     目录（specs/<kind>/<id>.md、changes/<changeId>/*.md、archive/<id>/vN.md）。
 * Definition / Consumer 零改动（见 definition.ts 文件头「真实落地」段落）。
 */
import { Context } from '@deepseek-ai/cordis'
import {
  SpecStore,
  type Spec,
  type SpecChange,
  type SpecKind,
  type SpecTemplate,
  type VersionedSpec,
} from './definition.js'

/** 三件套模板预置：每 kind 一份结构化骨架（指导内容生成与完整性自检）。 */
const presetTemplates: Record<SpecKind, SpecTemplate> = {
  requirement: {
    kind: 'requirement',
    name: 'requirement-template',
    sections: [
      {
        title: '用户故事',
        guide: '以「作为<角色>，我希望<能力>，以便<价值>」描述业务意图（grill-me 澄清的起点）',
      },
      {
        title: '验收标准',
        guide: 'Given/When/Then 形式，每条可独立验证（接 acceptance 三件套）',
      },
      {
        title: 'NFR',
        guide: '性能/安全/可用性/可维护性等非功能约束（缺失即未完成）',
      },
      {
        title: '血缘',
        guide: 'basedOn 指向被细化的上游需求（无上游 = 血缘链根）',
      },
    ],
  },
  design: {
    kind: 'design',
    name: 'design-template',
    sections: [
      {
        title: '方案概述',
        guide: '一句话说明要解决什么问题 + 核心思路',
      },
      {
        title: 'ADR',
        guide: '决策记录：背景 / 候选方案 / 权衡 trade-off / 结论（L2 Documentation 自动填充）',
      },
      {
        title: '数据模型',
        guide: '实体 / 关系 / 字段级定义（接数据模型评审）',
      },
      {
        title: '风险与回退',
        guide: '已知风险 + 备选方案（决策可回退）',
      },
      {
        title: '血缘',
        guide: 'basedOn 指向要实现的 requirement',
      },
    ],
  },
  acceptance: {
    kind: 'acceptance',
    name: 'acceptance-template',
    sections: [
      {
        title: '功能验收清单',
        guide: '逐条列出可执行验收项（通过/失败判据明确）',
      },
      {
        title: '边界与异常场景',
        guide: '空值 / 并发 / 超时 / 非法输入等边界（接 Testing 阶段用例）',
      },
      {
        title: '测试起点',
        guide: '每项验收项映射到测试用例/数据（缺陷泄漏可度量的前提）',
      },
      {
        title: '血缘',
        guide: 'basedOn 指向要验证的 design',
      },
    ],
  },
}

/** 当前 ISO 时间戳。 */
function now(): string {
  return new Date().toISOString()
}

/** 版本递增：'v1' → 'v2'；格式不符按 v1 起算（Provider 内部生成，调用方不可 patch）。 */
function bumpVersion(version: string): string {
  const match = /^v(\d+)$/.exec(version)
  const base = match?.[1] !== undefined ? Number(match[1]) : 0
  return `v${base + 1}`
}

/** kind → 人读标签（create 缺省 summary 用）。 */
function kindLabel(kind: SpecKind): string {
  switch (kind) {
    case 'requirement':
      return '需求'
    case 'design':
      return '设计'
    case 'acceptance':
      return '验收'
  }
}

export class VersionedSpecStore extends SpecStore {
  /** specs/ 区：key = spec id；value = 当前有效版（status='approved'）。 */
  private readonly specs = new Map<string, VersionedSpec>()
  /** changes/ 区：key = changeId；value = 变更提案（草稿 spec 快照，draft → ready）。 */
  private readonly changes = new Map<string, SpecChange>()
  /** archive/ 区：key = spec id；value = 历史版本数组（v1、v2、…，带 archivedAt）。 */
  private readonly archive = new Map<string, VersionedSpec[]>()
  /** 每 kind 独立自增序号（requirement-001 / design-001 / acceptance-001）。 */
  private readonly nextSeq: Record<SpecKind, number> = {
    requirement: 1,
    design: 1,
    acceptance: 1,
  }
  /** changeId 全局自增序号（change-001 / change-002 / ...）。 */
  private nextChangeSeq = 1

  constructor(ctx: Context) {
    super(ctx)
    // 预置三件套模板：内容生成与完整性自检的结构骨架（getTemplate(kind) 取回）。
    // 真实落地：模板可外置为 OpenSpec 目录的 template/ 文件，本处只是内存预置。
  }

  /** Provider 自报标识：versioned-specs（与 seams/* 的 providerName 约定一致）。 */
  override providerName(): string {
    return 'versioned-specs'
  }

  override create(
    kind: SpecKind,
    title: string,
    content: string,
    summary?: string,
  ): SpecChange {
    const seq = this.nextSeq[kind] ?? 0
    this.nextSeq[kind] = seq + 1
    const spec: VersionedSpec = {
      id: `${kind}-${String(seq).padStart(3, '0')}`,
      kind,
      title,
      content,
      status: 'draft',
      version: 'v1',
      updatedAt: now(),
    }
    const change: SpecChange = {
      changeId: `change-${String(this.nextChangeSeq).padStart(3, '0')}`,
      spec,
      summary: summary ?? `新建${kindLabel(kind)}`,
      updatedAt: now(),
    }
    this.nextChangeSeq += 1
    // 新 spec 一律落 changes/ 区（draft），经 approve 才进 specs/ 区。
    this.changes.set(change.changeId, change)
    return change
  }

  override get(id: string): VersionedSpec | undefined {
    // 当前状态视图：specs/ 区当前有效版优先，未批准时回退 changes/ 区草稿。
    return this.specs.get(id) ?? this.findDraft(id)?.spec
  }

  override update(id: string, patch: Partial<Spec>): VersionedSpec {
    const current = this.specs.get(id)
    const change = current === undefined ? this.findDraft(id) : undefined
    const currentSpec = current ?? change?.spec
    if (currentSpec === undefined) {
      // 只严不松：未知 id 抛错（不能静默无操作），与 dev-profile.checkLint 的失败口径一致。
      throw new Error(
        `spec not found: '${id}' (specs/ 区: ${[...this.specs.keys()].join(', ') || 'none'}; changes/ 区: ${[...this.changes.values()].map((c) => c.spec.id).join(', ') || 'none'})`,
      )
    }
    if (patch.kind !== undefined && patch.kind !== currentSpec.kind) {
      // kind 是 spec 的身份（三件套类型），不允许变更。
      throw new Error(`spec kind is immutable: '${id}' cannot change '${currentSpec.kind}' → '${patch.kind}'`)
    }
    if (patch.basedOn !== undefined) {
      for (const upstream of patch.basedOn) {
        if (upstream === id) {
          throw new Error(`spec.basedOn cannot reference itself: '${id}'`)
        }
        // 血缘必须可解析：上游在 specs/ 或 changes/ 区任一存在即可（archive/ 历史版
        // 不是活引用），否则断链，拒绝写入（只严不松）。
        const upstreamSpec = this.specs.get(upstream) ?? this.findDraft(upstream)?.spec
        if (upstreamSpec === undefined) {
          throw new Error(`spec.basedOn references missing spec: '${upstream}' (id='${id}')`)
        }
      }
    }
    if (current !== undefined && patch.status !== undefined) {
      // 治理：specs/ 区当前有效版（approved）的 status 不可直接改——有效 spec 只能
      // 经「新 change（draft）→ approve」重批（只严不松，防绕过人工缝合点）。
      throw new Error(
        `spec '${id}' is approved in specs/ 区: status cannot be mutated directly — open a new change (create → update → approve) instead`,
      )
    }
    // 每次 update 产生新版本（vN → v(N+1)），旧版进 archive/ 区（带 archivedAt）。
    const updated: VersionedSpec = {
      ...currentSpec,
      ...patch,
      id, // id 不可被 patch 覆盖（不可变）
      kind: currentSpec.kind, // kind 不可变更（上面已校验）
      version: bumpVersion(currentSpec.version),
      archivedAt: undefined, // 新版本是当前版，不携带归档时间
      updatedAt: now(),
    }
    this.archiveVersion(id, currentSpec)
    if (current !== undefined) {
      // specs/ 区：当前有效版原地换新（status 保持 approved）。
      this.specs.set(id, updated)
    } else if (change !== undefined) {
      // changes/ 区：草稿换新快照，changeId / summary 保持不变（同一变更提案演进）。
      this.changes.set(change.changeId, { ...change, spec: updated, updatedAt: now() })
    } else {
      // 不可达：currentSpec 存在时 change 必已取到（见上）。
      throw new Error(`spec not found: '${id}'`)
    }
    return updated
  }

  override list(kind?: SpecKind): VersionedSpec[] {
    // specs/ 区 = 当前有效 spec；draft/ready 在 changes/ 区（listChanges 列出）。
    const all = [...this.specs.values()]
    return kind === undefined ? all : all.filter((spec) => spec.kind === kind)
  }

  override getTemplate(kind: SpecKind): SpecTemplate {
    const template = presetTemplates[kind]
    if (template === undefined) {
      // kind 是封闭联合，正常调用到不了这里；只严不松，防御非法入参。
      throw new Error(`spec template not found for kind '${kind}' (available: ${Object.keys(presetTemplates).join(', ')})`)
    }
    return template
  }

  override listVersions(id: string): VersionedSpec[] {
    if (this.specs.has(id) === false && this.findDraft(id) === undefined) {
      // 只严不松：未知 id 抛错（listVersions 必须能寻址到 spec 的版本史）。
      throw new Error(
        `spec not found: '${id}' (no version history; specs/ 区或 changes/ 区必须包含该 spec)`,
      )
    }
    // archive/ 区历史版（v1、v2、…，按归档顺序）+ 当前有效版（specs/ 或 changes/）。
    const archived = this.archive.get(id) ?? []
    const current = this.specs.get(id) ?? this.findDraft(id)?.spec
    const versions: VersionedSpec[] = [...archived]
    if (current !== undefined) versions.push(current)
    return versions
  }

  override listChanges(): SpecChange[] {
    // changes/ 区全部 in-progress 变更提案（待批准草稿）。
    return [...this.changes.values()]
  }

  override approve(id: string): VersionedSpec {
    const change = this.findDraft(id)
    if (change === undefined) {
      // 只严不松：无待批准草稿（未知 id / 已批准）抛错，不静默无操作。
      const existing = [...this.specs.keys()].join(', ') || 'none'
      throw new Error(
        `no pending change for spec '${id}' (approve moves a draft from changes/ 区 to specs/ 区; already-approved: ${existing})`,
      )
    }
    // changes/ → specs/：status='approved'，version 保持草稿的当前版，change 移除。
    const approved: VersionedSpec = {
      ...change.spec,
      status: 'approved',
      updatedAt: now(),
    }
    this.specs.set(id, approved)
    this.changes.delete(change.changeId)
    return approved
  }

  /** 在 changes/ 区按 spec id 找变更提案（draft/ready 均在此区）。 */
  private findDraft(id: string): SpecChange | undefined {
    for (const change of this.changes.values()) {
      if (change.spec.id === id) return change
    }
    return undefined
  }

  /** 把旧版本推进 archive/ 区（带 archivedAt，按归档顺序追加 = 版本升序）。 */
  private archiveVersion(id: string, version: VersionedSpec): void {
    const archived = [...(this.archive.get(id) ?? []), { ...version, archivedAt: now() }]
    this.archive.set(id, archived)
  }
}

export default VersionedSpecStore
