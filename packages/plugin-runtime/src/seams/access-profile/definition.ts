/**
 * AccessProfileRuntime — 阶段接入深度四态（accessProfile）seam 的 Definition。
 *
 * seam 三件套之一：Definition 只声明 `ctx.accessProfile` 的接口契约，不携带任何实现。
 * Provider（实现类，见 provider.ts）加载即注册 `ctx.accessProfile`；Consumer（consumer.ts）
 * 通过 `inject: ['accessProfile']` 依赖就绪后使用。替换 Provider = patch 里换一行 name，
 * Definition 与 Consumer 零改动。
 *
 * ── 阶段四态 = 接入深度刻度（跳过 / 人工 / AI辅助 / AI主导）─────────────────
 * 对应 WBS 4.2「阶段四态」与档位阶梯 D0-D3：每个阶段一格标注 AI 接入深度，
 * 编排层按 accessProfile 配置裁剪运行范围：
 *   D0 skip        跳过：该阶段不进入运行范围（编排层裁剪掉，不创建执行体）；
 *   D1 manual      人工：人类全权执行，AI 不介入（Level 2 的阶段间人工缝合点）；
 *   D2 ai-assisted AI辅助：AI 辅助人类（起草/建议/预检），人类决策；
 *   D3 ai-driven   AI主导：AI 主导执行，人类验证（Level 2 的 Decision-Maker / Validator）。
 * 裁剪语义：skip 阶段不跑、manual 阶段人工、ai-assisted / ai-driven 阶段 AI 介入。
 *
 * ── 这是 contracts 契约变更之前的 Cordis 骨架示范 ──────────────────────────
 * 真实落地接 contracts 的 stage-node.mode（@dlc/contracts：StageNode.mode /
 * StageState.mode，现仅 'ai' | 'manual' | 'skip' 三态，需扩为四态
 * 'ai' → 'ai-assisted' | 'ai-driven'）。在此之前，本 seam 以运行时数据
 * （stageId → AccessProfileEntry）先跑通「四态标注 + 编排层按配置裁剪」的完整闭环。
 *
 * `providerName(): string`：Provider 自报标识（如 'default-access-profile'），用于
 * 日志与可追溯性。注：不能叫 `name()` —— vendored cordis 的 `Service` 基类已声明并
 * 赋值 `name: string`（`super(ctx,'accessProfile')` 时 `this.name='accessProfile'`），
 * 同名方法运行期被自有属性遮蔽、类型期触发 TS2416，故用 `providerName()`（约定与
 * seams/{dev-profile,stage-orchestration,execution,ai-capability,gate-l3} 一致）。
 */
import { Context, Service } from '@deepseek-ai/cordis'

/** 阶段接入深度四态（WBS 4.2 阶段四态，档位阶梯 D0-D3 的刻度）。 */
export type AccessMode = 'skip' | 'manual' | 'ai-assisted' | 'ai-driven'

/** 单个阶段的接入深度标注：stageId → mode（+ 可选档位 tier）。 */
export interface AccessProfileEntry {
  /** 阶段 id（编排寻址键，如 'develop' / 'test'）。 */
  stageId: string
  /** 接入深度四态：skip=跳过 / manual=人工 / ai-assisted=AI辅助 / ai-driven=AI主导。 */
  mode: AccessMode
  /** 档位阶梯标注（D0=skip / D1=manual / D2=ai-assisted / D3=ai-driven）；可选。 */
  tier?: string
}

/** 类型化 `ctx.accessProfile` 访问（TS 声明合并）。 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    accessProfile: AccessProfileRuntime
  }
}

/** accessProfile seam 的实现契约：写入 / 读取 / 列出 / Provider 自报。 */
export abstract class AccessProfileRuntime extends Service {
  constructor(ctx: Context) {
    super(ctx, 'accessProfile')
  }

  /**
   * 写入（覆盖）一个阶段的接入深度标注；同一 stageId 重复写入按 set 语义覆盖
   * （与 Map.set 一致，编排层可随时调整某阶段的接入深度）。
   */
  abstract set(entry: AccessProfileEntry): void

  /** 按 stageId 读取接入深度标注；未知阶段返回 undefined（不抛错，供调用方降级）。 */
  abstract get(stageId: string): AccessProfileEntry | undefined

  /** 列出全部阶段的接入深度标注（编排层按此裁剪运行范围）。 */
  abstract list(): AccessProfileEntry[]

  /** Provider 自报标识（如 'default-access-profile'），用于日志与可追溯性。 */
  abstract providerName(): string
}
