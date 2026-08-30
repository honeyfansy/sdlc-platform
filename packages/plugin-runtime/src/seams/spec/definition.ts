/**
 * SpecStore — Spec 三件套 seam 的 Definition（抽象 Service 子类）。
 *
 * seam 三件套之一：Definition 只声明 `ctx.specs` 的接口契约，不携带任何实现。
 * Provider（实现类，见 provider.ts）加载即注册 `ctx.specs`；Consumer（consumer.ts）
 * 通过 `inject: ['specs']` 依赖就绪后使用。替换 Provider = patch 里换一行 name，
 * Definition 与 Consumer 零改动。
 *
 * ── Spec 三件套 = 阶段产物（Req / Design / Acceptance）──────────────────────
 * 「Spec 三件套」是 Requirements → Architecture → Development → Testing →
 * Documentation 五阶段 SDLC 里每个阶段的**声明式阶段产物**，以血缘（basedOn）
 * 串成 Req → Design → Acceptance 可追溯链（L2 Traceability 最小闭环）：
 *   1) requirement（需求）——用户故事/结构化需求/验收标准/NFR，血缘链的根；
 *   2) design（设计）——方案设计/ADR/数据模型，basedOn 指向它要实现的 requirement；
 *   3) acceptance（验收）——验收清单/边界场景/测试起点，basedOn 指向它要验证的 design。
 * 每种 kind 配一份结构化模板（SpecTemplate：kind + 章节骨架），由 Provider 预置、
 * 经 `getTemplate(kind)` 取回，指导内容生成与完整性自检（缺章节即未完成）。
 *
 * ── 三区版本化存储（OpenSpec specs/ changes/ archive/ 机制）──────────────────
 * spec 的存储形态是**三区 + 版本**（与 OpenSpec 目录布局一一对应）：
 *   - specs/ 区 = 当前有效 spec（每个 spec 一份最新版，status='approved'）；
 *   - changes/ 区 = 变更中 spec（in-progress 草稿，带 changeId，draft → ready）；
 *   - archive/ 区 = 历史版本（每次 update 旧版进 archive，version 递增 v1/v2/...）。
 * 生命周期 = draft（changes/）→ ready（changes/）→ approved（specs/）；
 * `approve(id)` 是草稿进入 specs/ 区的唯一通道（人工批准 = L2「阶段间由人工缝合」）。
 *
 * ── 真实落地（api 端点 + orc-human 澄清节点 + OpenSpec 三区持久化）───────────
 * 本契约当前由内存实现承载（见 provider.ts），但**语义即真实形态**，落地只换
 * Provider 的存储介质与写入路径，本文件零改动：
 *   - **spec CRUD 走 api 端点**：create/get/update/approve/list 映射到 api 包的
 *     REST/gRPC 端点——编排层与前端经 api 读写 spec，不直连 ctx.specs；
 *   - **grill-me 澄清接 orc-human 澄清节点**：requirement 的 content 不是一次成稿，
 *     而是经 grill-me 式澄清问答（一次一问、附推荐答案）收敛成结构化需求；澄清
 *     回合经 orc-human 的人工确认流落进 spec（随 version 可追溯）；
 *   - **OpenSpec specs/ changes/ archive/ 三区与本地三区对应**：本契约的三区 +
 *     version / changeId 与 OpenSpec 目录布局一一对应，落盘后可直接接 OpenSpec
 *     工具链审计（specs/ 存当前状态、changes/ 存进行中变更提案、archive/ 存历史）。
 * 本 seam 的 id / basedOn / status / version 契约保持不变，只换 Provider（见
 * provider.ts 文件头「真实落地」段落）。
 *
 * `providerName(): string`：Provider 自报标识（如 'versioned-specs'），用于日志与
 * 可追溯性。注：不能叫 `name()` —— vendored cordis 的 `Service` 基类已声明并赋值
 * `name: string`（`super(ctx,'specs')` 时 `this.name='specs'`），同名方法运行期被
 * 自有属性遮蔽、类型期触发 TS2416，故用 `providerName()`（约定与
 * seams/{dev-profile,stage-orchestration,execution,ai-capability,gate-l3} 一致）。
 */
import { Context, Service } from '@deepseek-ai/cordis'

/** Spec 种类：三件套的阶段产物类型（需求 / 设计 / 验收）。 */
export type SpecKind = 'requirement' | 'design' | 'acceptance'

/** Spec 状态：阶段产物在人工缝合点之间的流转（草稿 → 就绪 → 已批准）。 */
export type SpecStatus = 'draft' | 'ready' | 'approved'

/** 一条 spec：三件套的单元（id 寻址、kind 分型、basedOn 血缘、status 门禁流转）。 */
export interface Spec {
  /** spec 唯一 id（Provider 生成，如 'requirement-001'），血缘链寻址键。 */
  id: string
  /** 阶段产物类型：requirement | design | acceptance。 */
  kind: SpecKind
  /** 标题（人读摘要，如「工单进度查看 · 设计」）。 */
  title: string
  /** 正文（requirement 为用户故事/结构化需求；design 为方案/ADR；acceptance 为验收清单）。 */
  content: string
  /** 状态流转：draft → ready → approved（人工批准后才进入 specs/ 区）。 */
  status: SpecStatus
  /** 血缘上游 spec id 列表（数组支持多上游；三件套链中通常为单元素）。 */
  basedOn?: string[]
  /** 最近一次创建/更新的 ISO 时间戳（可追溯性）。 */
  updatedAt: string
}

/**
 * 版本化 spec：存储单元（specs/ 区当前有效版 / archive/ 区历史版 / changes/ 区草稿）。
 * 在 Spec 之上加 version（v1/v2/...，Provider 在每次 update 时递增）与 archivedAt
 * （仅 archive/ 区历史版携带，记录「何时被更新顶替」）。
 */
export interface VersionedSpec extends Spec {
  /** 版本号（'v1' / 'v2' / ...）：specs/ 区为最新版，archive/ 区为历史版。 */
  version: string
  /** 归档时间（ISO）；undefined = 当前有效版（specs/ 或 changes/ 区）。 */
  archivedAt?: string
}

/** 模板章节：三件套骨架的一个组成部分（标题 + 填写指引）。 */
export interface SpecTemplateSection {
  /** 章节名（如「用户故事」「ADR」「验收清单」）。 */
  title: string
  /** 填写指引（示例/判据，指导内容生成与完整性自检）。 */
  guide: string
}

/**
 * Spec 模板：三件套每件的结构化骨架（kind + 章节清单）。
 * 由 Provider 预置（见 provider.ts），`getTemplate(kind)` 取回——内容生成前先取
 * 模板，缺章节即未完成（可追溯 + 可自检，不靠 LLM 猜结构）。
 */
export interface SpecTemplate {
  /** 模板所属三件套种类。 */
  kind: SpecKind
  /** 模板名（如 'requirement-template'）。 */
  name: string
  /** 结构骨架：章节清单（Req：用户故事/验收标准/NFR；Design：方案/ADR/数据模型；Acceptance：验收清单）。 */
  sections: SpecTemplateSection[]
}

/**
 * 变更提案：changes/ 区的一条 in-progress 草稿（带 changeId）。
 * changes/ 区以 changeId 寻址，spec 快照携带目标 spec 的 id/kind/content/status/version；
 * 批准（approve）后整个提案并入 specs/ 区（changeId 从 changes/ 区移除）。
 */
export interface SpecChange {
  /** 变更提案 id（如 'change-001'），changes/ 区寻址键。 */
  changeId: string
  /** 变更目标：草稿 spec 快照（含 id / kind / content / status / version）。 */
  spec: VersionedSpec
  /** 变更说明（人读摘要，如「新建需求：用户故事（grill-me 澄清起点）」）。 */
  summary: string
  /** 最近一次变更时间（ISO）。 */
  updatedAt: string
}

/** 类型化 `ctx.specs` 访问（TS 声明合并）。 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    specs: SpecStore
  }
}

/**
 * Spec 三件套 seam 的实现契约：三区版本化存储（specs/ changes/ archive/）+
 * 生命周期（draft → ready → approved）+ 三件套模板。
 * 实现方（VersionedSpecStore，见 provider.ts）加载即注册 `ctx.specs`。
 */
export abstract class SpecStore extends Service {
  constructor(ctx: Context) {
    super(ctx, 'specs')
  }

  /** Provider 自报标识（如 'versioned-specs'），用于日志与可追溯性。 */
  abstract providerName(): string

  /**
   * 创建一条 spec（kind + title + content），落 **changes/ 区**：初始 status='draft'、
   * version='v1'、无 basedOn（血缘由 update 挂接）。返回变更提案（含 changeId +
   * 草稿快照）；summary 为变更说明，缺省按 kind 生成。
   */
  abstract create(
    kind: SpecKind,
    title: string,
    content: string,
    summary?: string,
  ): SpecChange

  /**
   * 按 id 读取 spec 的当前状态：优先 specs/ 区（当前有效版），未批准时回退
   * changes/ 区草稿；未知 id 返回 undefined（不抛错，供调用方降级）。
   */
  abstract get(id: string): VersionedSpec | undefined

  /**
   * 按 id 更新 spec 字段（patch 部分合并；id 不可变，updatedAt 自动刷新）。
   * **每次 update 产生新版本（vN → v(N+1)）、旧版进 archive/ 区**（带 archivedAt），
   * 新版本留在原区（changes/ 区草稿换新快照、specs/ 区当前版换新）。约束（只严不松）：
   *   - 未知 id 抛错；basedOn 上游必须在 specs/ 或 changes/ 区存在（血缘可解析，
   *     防静默断链），且不能自引用；
   *   - kind 不可变更（三件套类型是 spec 的身份）；specs/ 区（approved）spec 的
   *     status 不可直接改（治理：有效 spec 只能经「新 change → approve」重批）。
   * draft → ready 的流转即 update(id, { status: 'ready' })（仍在 changes/ 区）。
   */
  abstract update(id: string, patch: Partial<Spec>): VersionedSpec

  /** 列出 specs/ 区当前有效 spec；传 kind 则只列该种类（draft/ready 在 changes/ 区，见 listChanges）。 */
  abstract list(kind?: SpecKind): VersionedSpec[]

  /** 取回某 kind 的三件套模板（结构骨架）；未知 kind 抛错（kind 是封闭联合）。 */
  abstract getTemplate(kind: SpecKind): SpecTemplate

  /** 列出某 spec 的全部版本：archive/ 区历史版（v1、v2、…）+ 当前有效版；未知 id 抛错。 */
  abstract listVersions(id: string): VersionedSpec[]

  /** 列出 changes/ 区全部 in-progress 变更提案（待批准草稿，带 changeId）。 */
  abstract listChanges(): SpecChange[]

  /**
   * 批准一条变更提案：changes/ → specs/，status → 'approved'（人工批准 = L2 阶段
   * 缝合点）。无对应待批准草稿（未知 id / 已批准）抛错（只严不松）。
   */
  abstract approve(id: string): VersionedSpec
}
