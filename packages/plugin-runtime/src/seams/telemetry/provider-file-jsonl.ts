/**
 * FileJsonlTelemetryRuntime — telemetry seam 的 Provider：内存缓冲 + flush 落盘 JSONL。
 *
 * seam 三件套之二：作为插件加载（loader entry name 指向本文件），cordis 识别
 * Service 子类，`super(ctx, 'telemetry')` 在 fiber 激活时注册 `ctx.telemetry`，
 * fiber 卸载时自动撤销 —— 「加载即注册、卸载即撤销」的可逆副作用。
 *
 * emit 只 push 进内存数组（不落盘）；flush 才把缓冲一次性 append 到相对进程 cwd 的
 * `events/telemetry.jsonl`（每行一条 JSON 事件）。写前确保 `events/` 目录存在；
 * 该目录已在仓库 .gitignore 中（`events/` 模式任意深度命中），运行产物不污染 git。
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { TelemetryRuntime, type TelemetryEvent } from './definition.js'

export class FileJsonlTelemetryRuntime extends TelemetryRuntime {
  private readonly buffer: TelemetryEvent[] = []

  override provider(): string {
    return 'file-jsonl'
  }

  override async emit(event: TelemetryEvent): Promise<void> {
    this.buffer.push(event)
  }

  override async flush(): Promise<void> {
    if (this.buffer.length === 0) return
    const dir = resolve(process.cwd(), 'events')
    mkdirSync(dir, { recursive: true })
    const file = resolve(dir, 'telemetry.jsonl')
    for (const event of this.buffer.splice(0)) {
      appendFileSync(file, `${JSON.stringify(event)}\n`, 'utf8')
    }
  }
}

export default FileJsonlTelemetryRuntime
