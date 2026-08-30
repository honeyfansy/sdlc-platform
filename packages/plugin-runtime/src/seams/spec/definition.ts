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
 * 串成一条可追溯链：
 *   1) requirement（需求）——用户故事/结构化需求，是血缘链的根；
 *   2) design（设计）——方案设计/ADR/数据模型，basedOn 指向它要实现的 requirement；
 *   3) acceptance（验收）——验收标准/测试起点，basedOn 指向它要验证的 design。
 * Req → Design → Acceptance 三件套 + basedOn 血缘 = L2 Traceability 的最小闭环：
 * 从验收产物沿 basedOn 可一路回溯到需求，是「返工/缺陷泄漏可度量」的前提。
 * 阶段产物经 `status`（draft → ready → approved）流转，由人工（Decision-Maker）
 * 批准后才进入下一阶段——对应 L2「阶段间仍由人工缝合」。
 *
 * ── 真实落地（grill-me 澄清 + OpenSpec 机制 → orc-config / org 需求）────────
 * 本 seam 是内存骨架示范：id 自增、内容为纯文本、无持久化。真实落地时：
 *   - **grill-me 澄清**：requirement 的 content 不是一次成稿，而是经 grill-me 式
 *     澄清问答（一次一问、附推荐答案）把「作为用户，我希望…以便…」从模糊业务
 *     意图收敛成结构化需求；澄清问答记录应随 spec 一起沉淀（可追溯）；
 *   - **OpenSpec 机制**：specs / changes / archive 三区（OpenSpec 规范：specs 存
 *     当前状态、changes 存进行中的变更提案、archive 存已归档版本）是 spec 的
 *     真实存储形态，versioned spec（version / change id）落 archive 供审计；
 *   - **接 orc-config / org 需求**：spec 的创建/更新/批准走 orc-config 的配置
 *     化生命周期（谁有权批准、哪些 kind 必须成对出现），并由 orc-human 把
 *     grill-me 澄清回合接到人工确认流；本 seam 的 id / basedOn / status 契约
 *     保持不变，只换 Provider 的存储与写入路径。
 *
 * `providerName(): string`：Provider 自报标识（如 'memory-specs'），用于日志与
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
  /** 正文（requirement 为用户故事/结构化需求；design 为方案；acceptance 为验收标准）。 */
  content: string
  /** 状态流转：draft → ready → approved（人工批准后才进入下一阶段）。 */
  status: SpecStatus
  /** 血缘上游 spec id 列表（数组支持多上游；三件套链中通常为单元素）。 */
  basedOn?: string[]
  /** 最近一次创建/更新的 ISO 时间戳（可追溯性）。 */
  updatedAt: string
}

/** 类型化 `ctx.specs` 访问（TS 声明合并）。 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    specs: SpecStore
  }
}

/** Spec 三件套 seam 的实现契约：创建 / 读取 / 更新 / 按 kind 列出 / 自报标识。 */
export abstract class SpecStore extends Service {
  constructor(ctx: Context) {
    super(ctx, 'specs')
  }

  /**
   * 创建一条 spec（kind + title + content），初始 status='draft'、无 basedOn。
   * 返回完整 spec（含 Provider 生成的 id / updatedAt）；血缘由调用方经
   * update(id, { basedOn }) 挂接。
   */
  abstract create(kind: SpecKind, title: string, content: string): Spec

  /** 按 id 读取 spec；未知 id 返回 undefined（不抛错，供调用方降级）。 */
  abstract get(id: string): Spec | undefined

  /**
   * 按 id 更新 spec 字段（patch 部分合并；id 不可变，updatedAt 自动刷新）。
   * 未知 id 抛错；basedOn 指向不存在的上游 id 抛错（血缘必须可解析，
   * 「只严不松」防静默断链）；kind 不可变更（三件套类型是 spec 的身份）。
   */
  abstract update(id: string, patch: Partial<Spec>): Spec

  /** 列出全部 spec；传 kind 则只列该种类（list() 与 list('requirement') 均可用）。 */
  abstract list(kind?: SpecKind): Spec[]

  /** Provider 自报标识（如 'memory-specs'），用于日志与可追溯性。 */
  abstract providerName(): string
}
