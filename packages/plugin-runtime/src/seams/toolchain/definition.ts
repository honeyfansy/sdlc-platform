/**
 * ToolchainRuntime — 第三层企业工具链（Enterprise Toolchain）seam 的 Definition。
 *
 * 对应 SDLC Level 2 图的 Enterprise Toolchain 五族：ALM（需求/待办/可追溯）、
 * Git/IDE、CI/CD、Test Management、Wiki/Docs。seam 三件套之一：Definition 只声明
 * `ctx.toolchain` 的接口契约（连接器注册 + connect/list），不携带任何实现。
 * Provider（实现类）加载即注册 `ctx.toolchain`；Consumer 通过 `inject: ['toolchain']`
 * 依赖就绪后使用。替换 Provider（例如把默认 stub 换成真实企业系统连接器）即可替换
 * 整个工具链接入能力，Definition 与 Consumer 零改动。
 *
 * 对应 DSH 的 `packages/subprocess/subprocess/src/index.ts` 形态：
 * `export abstract class SubprocessRuntime extends Service { constructor(ctx){ super(ctx,'subprocess') } ... }`
 */
import { Context, Service } from '@deepseek-ai/cordis'

/** 一个工具连接器：某个外部企业系统（ALM/Git/CI-CD/Test Management/Wiki）的接入点。 */
export interface ToolConnector {
  /** 连接器 id：alm / git / cicd / test-management / wiki。 */
  id: string
  /**
   * 发起连接。`ok: false` 表示未能建立连接（stub 或接入失败），`detail` 说明原因；
   * 契约不承诺成功，实现方必须诚实标注未接入状态。
   */
  connect(): Promise<{ ok: boolean; detail: string }>
}

/** 类型化 `ctx.toolchain` 访问（TS 声明合并）。 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    toolchain: ToolchainRuntime
  }
}

/** ToolchainRuntime seam 的实现契约。 */
export abstract class ToolchainRuntime extends Service {
  constructor(ctx: Context) {
    super(ctx, 'toolchain')
  }

  /** 注册一个连接器到注册表（Provider 预置，或后续独立 Provider 追加）。 */
  abstract register(conn: ToolConnector): void

  /** 按 id 连接一个工具；未知 id 返回 `{ ok: false, detail }`。 */
  abstract connect(id: string): Promise<{ ok: boolean; detail: string }>

  /** 列出当前注册的全部连接器 id。 */
  abstract list(): string[]
}
