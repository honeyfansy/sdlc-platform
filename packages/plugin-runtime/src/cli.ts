#!/usr/bin/env node
/**
 * plugin-runtime 最小 CLI（tsx 直接运行，不必做成发布 bin）。
 *
 *   --dump-config              离线复算组合树并打印可加载 YAML（!!js 不求值）
 *   --boot                     真实 boot：空 profile 根 + demo patch，验证 seam 闭环
 *   --patch <file>             覆盖默认 patch 文件（默认 config/demo.cordis.patch.yml）
 *
 * 例：
 *   pnpm --filter @dlc/plugin-runtime exec tsx src/cli.ts --dump-config
 *   pnpm --filter @dlc/plugin-runtime exec tsx src/cli.ts --boot
 *   SDLC_DEMO_LABEL=prod pnpm --filter @dlc/plugin-runtime exec tsx src/cli.ts --boot
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot, loadPatchFile, type PatchOptions } from './boot.js'
import { renderConfigDump } from './dump-config.js'

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url))
const DEFAULT_CONFIG = resolve(PACKAGE_DIR, 'config/empty.cordis.yml')
const DEFAULT_PATCH = resolve(PACKAGE_DIR, 'config/demo.cordis.patch.yml')

interface CliArgs {
  mode: 'dump-config' | 'boot'
  patchFile: string
}

function parseArgs(argv: readonly string[]): CliArgs {
  let mode: CliArgs['mode'] = 'dump-config'
  let patchFile = DEFAULT_PATCH
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--boot') {
      mode = 'boot'
    } else if (arg === '--dump-config') {
      mode = 'dump-config'
    } else if (arg === '--patch') {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new Error('--patch needs a file path')
      }
      patchFile = resolve(value)
      i += 1
    } else if (arg === '--help' || arg === '-h') {
      console.log(`
usage: tsx src/cli.ts [--boot | --dump-config] [--patch <file>]

  --dump-config   compose the config tree offline and print loadable YAML (default)
  --boot          boot the real plugin tree (empty root + patches) and verify the seam loop
  --patch <file>  override the patch file (default: config/demo.cordis.patch.yml)
`)
      process.exit(0)
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  return { mode, patchFile }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const patches: PatchOptions[] = loadPatchFile(args.patchFile)
  if (args.mode === 'dump-config') {
    const yamlText = renderConfigDump(DEFAULT_CONFIG, [
      { label: args.patchFile, patches },
    ])
    process.stdout.write(yamlText)
    return
  }
  // --boot：真实启动并验证 seam 闭环。
  const ctx = await boot({
    configPath: DEFAULT_CONFIG,
    patches,
  })
  try {
    console.log('[cli] boot settled. loader entries:')
    for (const entry of ctx.loader.entries()) {
      const state = entry.fiber?.state
      console.log(`[cli]   - id=${entry.id} name=${entry.options.name} fiber=${state !== undefined ? FiberStateName[state] : 'none'} disabled=${entry.disabled}`)
    }
    // Consumer 的 apply 已在激活时打印 seam 可用性；这里再以 root ctx 直接读一次
    // 已挂载的服务，作为闭环的最终断言。断言按 patch 实际提供的 seam 执行——
    // 默认 demo patch 走 execution，--patch 换成 telemetry 等其它 seam 时不强制
    // execution 存在（这是 --patch 加非 execution seam 的最小支持）。
    const execution = ctx.get('execution')
    if (execution !== undefined) {
      console.log('[cli] seam closed: ctx.execution resolved on root context')
      const result = await execution.runStage({ stageId: 'audit' })
      console.log(`[cli] root-context runStage -> ${JSON.stringify(result)}`)
    }
    const telemetry = ctx.get('telemetry')
    if (telemetry !== undefined) {
      console.log(`[cli] seam closed: ctx.telemetry resolved on root context (provider=${telemetry.provider()})`)
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

/** FiberState 数值 → 名称（const enum 无运行时对象）。 */
const FiberStateName: Record<number, string> = {
  0: 'PENDING',
  1: 'LOADING',
  2: 'ACTIVE',
  3: 'FAILED',
  4: 'DISPOSED',
  5: 'UNLOADING',
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  process.exit(1)
})
