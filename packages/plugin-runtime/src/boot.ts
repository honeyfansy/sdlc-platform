/**
 * plugin-runtime boot — 最小 Cordis 启动胶水。
 *
 * 参照 DSH `packages/boot/app-boot/src/index.ts` 的 `boot()`（约 60 行核心）：
 * new Context → ctx.plugin(Loader) → 注册 cordis:include / cordis:group builtin →
 * mountRootInclude（根 include 挂空 profile 根 + patch 层）→ await loader.await() →
 * 激活审计（pending 列缺哪些服务、failed 抛原始堆栈）。
 *
 * 与 DSH 的差异（刻意最小化）：
 *  - 不加载 .env / home patch / HMR / fail-loud 进程守卫——那是产品外壳的职责；
 *  - 激活审计收敛为同步可读的失败列表，保留 plugin 原始堆栈。
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as yaml from 'js-yaml'
import { Context, type FiberState } from '@deepseek-ai/cordis'
import Loader, { type EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import Include, { entryListSchema, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import Group from '@deepseek-ai/cordis-plugin-group'

export type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
export type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
export { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
export { Context } from '@deepseek-ai/cordis'

/** 启动输入：根配置（空 profile 的条目列表）+ 按序应用的 overlay patch 层。 */
export interface BootOptions {
  /** 根配置文件路径（条目列表 YAML），相对 cwd 解析。 */
  configPath: string
  /** overlay patch 层，按序应用（后层覆盖先层）。缺省无 patch。 */
  patches?: PatchOptions[]
  /** 诊断前缀（错误信息抬头）。 */
  binName?: string
}

/**
 * 解析一个 patch 列表文件：顶层 YAML 数组（`@deepseek-ai/cordis-plugin-include` 的
 * `PatchOptions`，允许 `!!js` 表达式）。文件缺失抛错——调用方显式命名了该文件，
 * 缺失即配置错误，绝不能静默跳过。
 */
export function loadPatchFile(file: string, binName = 'plugin-runtime'): PatchOptions[] {
  let content: string
  try {
    content = readFileSync(resolve(file), 'utf8')
  } catch (error) {
    throw new Error(`${binName}: failed to read patch file ${resolve(file)}: ${String(error)}`)
  }
  let parsed: unknown
  try {
    parsed = yaml.load(content, { schema: entryListSchema })
  } catch (error) {
    throw new Error(`${binName}: failed to parse patch file ${resolve(file)}: ${String(error)}`)
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${binName}: patch file ${resolve(file)} must be a top-level YAML array of patch entries`)
  }
  return parsed as PatchOptions[]
}

// FiberState 是 const enum，无运行时对象；数值镜像与 cordis 源码保持一致。
const FIBER_PENDING = 0 as FiberState.PENDING
const FIBER_ACTIVE = 2 as FiberState.ACTIVE
const FIBER_FAILED = 3 as FiberState.FAILED

/** 抛出 plugin 值时不丢弃 Error 的原始堆栈。 */
function formatActivationError(error: unknown): string {
  return error instanceof Error ? error.stack ?? error.message : String(error)
}

/**
 * 激活审计：已 settle 的 loader 树上，凡 enabled 条目没有 fiber（模块解析失败）或
 * 未进入 ACTIVE 即拒绝启动。PENDING 条目点名缺失服务；FAILED 条目经 fiber.await()
 * 取回私有 rejection 原因并带原始堆栈。
 */
export async function assertEntriesActivated(ctx: Context, binName: string): Promise<void> {
  const failures: string[] = []
  for (const entry of ctx.loader.entries()) {
    const fiber = entry.fiber
    if (fiber === undefined) {
      if (!entry.disabled) {
        failures.push(`${entry.options.name} (id=${entry.id}): no fiber — module failed to load`)
      }
      continue
    }
    if (entry.disabled) continue
    const state = fiber.state
    if (state === FIBER_ACTIVE) continue
    if (state === FIBER_FAILED) {
      try {
        await fiber.await()
      } catch (error) {
        failures.push(`${entry.options.name} (id=${entry.id}): ${formatActivationError(error)}`)
      }
      continue
    }
    if (state === FIBER_PENDING) {
      const missing = Object.keys(fiber.inject).filter((service) => fiber.ctx.get(service) === undefined)
      const subject = missing.length === 1 ? 'service' : 'services'
      failures.push(`${entry.options.name} (id=${entry.id}): pending (waiting for ${subject}: ${missing.join(', ') || 'unknown'})`)
    } else {
      failures.push(`${entry.options.name} (id=${entry.id}): fiber state ${String(state)}`)
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `${binName}: ${failures.length} entry(ies) did not activate\n${failures.join('\n')}`,
    )
  }
}

/**
 * 挂载根 include：根条目 `id: 'include'`、`name: 'cordis:include'`，config.path 指向
 * 根配置文件，patches 为 overlay。include 挂载后把 patch 应用到文件里的条目列表，
 * 并按需创建子条目（Provider/Consumer 即由此进入 loader 树）。
 */
export async function mountRootInclude(
  ctx: Context,
  absoluteConfigPath: string,
  patches: readonly PatchOptions[] = [],
): Promise<void> {
  ctx.loader.builtins.include = Include
  // cordis:group：patch insert 进 group 的形态由 loader 的 Group builtin 支撑。
  ctx.loader.builtins.group = Group
  const rootInclude: EntryOptions = {
    id: 'include',
    name: 'cordis:include',
    config: {
      path: pathToFileURL(absoluteConfigPath).href,
      ...(patches.length > 0 ? { patches: [...patches] } : {}),
    },
  }
  await ctx.loader.create(rootInclude)
}

/**
 * 启动 Loader 树并等待整树 settle，然后做激活审计。
 *
 * 相对 entry 名按根配置文件目录解析（include 会把自身 ctx.baseUrl 设为配置目录），
 * 经 file URL 直接 import `.ts` 源码（tsx 加载）；产物形态把行名换成 dist 下的 `.js`
 * 即可。裸包名在此无内部 loader 时按 Node ESM 从 loader 自身解析——注意 Node 的
 * 包自引用只认最近 package scope，故 vendored loader 内无法自引用本包，demo 用相对路径。
 *
 * @returns settle 后的根 Context（调用方负责 dispose）。
 * @throws 带标签错误：`prepare/loader 失败`、`plugin tree failed to load`、
 *   `entries did not activate`（附原始堆栈）。
 */
export async function boot(options: BootOptions): Promise<Context> {
  const binName = options.binName ?? 'plugin-runtime'
  const absoluteConfigPath = resolve(options.configPath)
  const patches = options.patches ?? []
  const ctx = new Context()
  try {
    ctx.baseUrl = pathToFileURL(dirname(absoluteConfigPath)).href + '/'
    await ctx.plugin(Loader)
    await mountRootInclude(ctx, absoluteConfigPath, patches)
    await ctx.get('loader')?.await()
    await assertEntriesActivated(ctx, binName)
    return ctx
  } catch (cause) {
    await ctx.fiber.dispose()
    const detail = cause instanceof Error ? cause.message : String(cause)
    // include 的事务性 apply 会逐层包装；最深原因是 plugin 自己抛出的错误。
    // AggregateError 的每个子错误都可能是独立 plugin 的失败，逐一展开保留原始堆栈。
    let deepest: unknown = cause
    while (deepest instanceof Error && deepest.cause !== undefined) deepest = deepest.cause
    const deepStack =
      deepest instanceof AggregateError
        ? `\n${deepest.errors.map(formatActivationError).join('\n')}`
        : deepest instanceof Error && deepest !== cause
          ? `\n${deepest.stack ?? deepest.message}`
          : ''
    throw new Error(`${binName}: plugin tree failed to load: ${detail}${deepStack}`, { cause })
  }
}
