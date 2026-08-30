/**
 * @dlc/plugin-runtime 公共入口。
 *
 * 包的角色：Cordis 式插件化运行时地基 —— 提供 boot（真实启动 + 激活审计）、
 * dump-config（离线复算组合树）与第一个可替换 seam 的完整示例
 * （execution: Definition / Provider / Consumer）。
 */
export {
  assertEntriesActivated,
  boot,
  loadPatchFile,
  mountRootInclude,
} from './boot.js'
export type { BootOptions } from './boot.js'
export type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
export type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
export { entryListSchema } from '@deepseek-ai/cordis-plugin-include'

export { renderConfigDump } from './dump-config.js'
export type { ConfigDumpLayer } from './dump-config.js'

export { ExecutionRuntime } from './seam-example/execution.js'
export type { StageContext } from './seam-example/execution.js'
export { MockExecutionRuntime } from './seam-example/provider-mock.js'
export { executionConsumer } from './seam-example/consumer.js'
export type { ExecutionConsumerConfig } from './seam-example/consumer.js'
