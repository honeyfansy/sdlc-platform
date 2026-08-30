/**
 * TelemetryRuntime — 观测上报 seam 的 Definition（抽象 Service 子类）。
 *
 * seam 三件套之一：Definition 只声明 `ctx.telemetry` 的接口契约，不携带任何实现。
 * Provider（实现类）加载即注册 `ctx.telemetry`；Consumer 通过 `inject: ['telemetry']`
 * 依赖就绪后使用它。替换 Provider 即可替换整个观测上报能力，无需改动 Definition 与 Consumer。
 *
 * 命名说明：provider 标识刻意用 `provider()` 而不是 `name()`——vendored cordis 的
 * `Service` 基类已声明 `public name!: string` 字段（构造时 `self.name = name` 写入实例
 * 字段），子类再声明 `name(): string` 方法会同时触发类型冲突（TS2416/TS2425）与运行时
 * 遮蔽（实例字段盖住原型方法）。`Service.name` 字段保留为服务注册名 'telemetry'。
 */
import { Context, Service } from '@deepseek-ai/cordis'

/** 类型化 `ctx.telemetry` 访问（TS 声明合并）。 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    telemetry: TelemetryRuntime
  }
}

/** 一条观测事件。`type` 命名事件种类，`traceId` 关联跨阶段链路，`message` 为可选载荷。 */
export interface TelemetryEvent {
  type: string
  traceId?: string
  message?: string
}

/** TelemetryRuntime seam 的实现契约。 */
export abstract class TelemetryRuntime extends Service {
  constructor(ctx: Context) {
    super(ctx, 'telemetry')
  }

  /**
   * Provider 标识（file-jsonl / otlp-stub），供消费端与配置审计区分当前实现。
   * 与服务注册名（`Service.name` === 'telemetry'）相互独立。
   */
  abstract provider(): string

  /** 上报一条事件。实现方决定缓冲策略；reject = 上报失败。 */
  abstract emit(event: TelemetryEvent): Promise<void>

  /** 冲刷缓冲区（落盘 / 发送远端）。 */
  abstract flush(): Promise<void>
}
