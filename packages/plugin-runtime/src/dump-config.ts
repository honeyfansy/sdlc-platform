/**
 * dump-config — 离线复算组合树。
 *
 * 复用 `@deepseek-ai/cordis-plugin-include` 的 `applyEntryPatches`（与 boot 挂载走同一条
 * patch 算法，dump 永不偏离 boot），在**不启动任何插件、不求值 `!!js`** 的前提下把
 * 根配置文件 + 各 patch 层复算为最终条目列表，并以 include 同款 YAML 方言输出
 * （`!!js` 表达式按原样打印，可再加载）。
 *
 * 每段连续同源行前加 `# == <来源>` 注释，标明行来自哪个文件、被哪些 patch 层改写。
 * patch 只原位改写或追加行，因此按位置差分快照即可标注 provenance。
 */
import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import * as yaml from 'js-yaml'
import { applyEntryPatches, entryListSchema, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'

/** 一个 patch 层：来源标签 + patch 列表（应用顺序 = 数组顺序，后层胜）。 */
export interface ConfigDumpLayer {
  label: string
  patches: PatchOptions[]
}

/** 离线复算：解析根配置 → 按层应用 patch → 渲染带 provenance 注释的可加载 YAML。 */
export function renderConfigDump(
  configPath: string,
  layers: readonly ConfigDumpLayer[],
  warn: (line: string) => void = (line) => void process.stderr.write(`${line}\n`),
): string {
  const absolute = resolve(configPath)
  let content: string
  try {
    content = readFileSync(absolute, 'utf8')
  } catch (error) {
    throw new Error(`plugin-runtime: failed to read config ${absolute}: ${String(error)}`)
  }
  let parsed: unknown
  try {
    parsed = yaml.load(content, { schema: entryListSchema })
  } catch (error) {
    throw new Error(`plugin-runtime: failed to parse config ${absolute}: ${String(error)}`)
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`plugin-runtime: config ${absolute} must be a top-level YAML array of entries`)
  }

  const baseLabel = basename(absolute)
  const base = parsed as Parameters<typeof applyEntryPatches>[0]
  // snapshot_k = 一次应用 1..k 层（展平）。applyEntryPatches 会 detach 条目列表但把
  // insert 行按引用从 patch 列表推入，故每次调用都克隆 patch，避免跨快照串扰。
  const snapshot = (count: number, warnings: string[]): ReturnType<typeof applyEntryPatches> => {
    const flattened = structuredClone(layers.slice(0, count).flatMap((layer) => layer.patches))
    return applyEntryPatches(base, flattened, (message: string, ...args: unknown[]) => {
      let index = 0
      warnings.push(message.replace(/%C/g, () => JSON.stringify(args[index++])))
    })
  }

  let previous = base
  let previousWarnings: string[] = []
  const provenance: { origin: string; patchedBy: string[] }[] = base.map(() => ({ origin: baseLabel, patchedBy: [] }))
  let composed = base
  for (let count = 1; count <= layers.length; count += 1) {
    const layer = layers[count - 1]
    if (layer === undefined) continue
    const warnings: string[] = []
    composed = snapshot(count, warnings)
    for (const line of warnings.slice(previousWarnings.length)) {
      warn(`plugin-runtime: [${layer.label}] ${line}`)
    }
    const before = previous.map((entry) => JSON.stringify(entry))
    for (let index = 0; index < composed.length; index += 1) {
      if (index >= before.length) {
        provenance.push({ origin: layer.label, patchedBy: [] })
      } else if (JSON.stringify(composed[index]) !== before[index]) {
        provenance[index]?.patchedBy.push(layer.label)
      }
    }
    previous = composed
    previousWarnings = warnings
  }
  return groupedDump(composed, provenance)
}

/** 按连续同源行分组，每组前加 `# == 来源（被 xx patch）` 注释。 */
function groupedDump(
  composed: readonly unknown[],
  provenance: readonly { origin: string; patchedBy: string[] }[],
): string {
  const lines: string[] = []
  let currentLabel: string | undefined
  let group: unknown[] = []
  const flush = (): void => {
    if (currentLabel === undefined || group.length === 0) return
    lines.push(`# == ${currentLabel}`)
    lines.push(yaml.dump(group, { schema: entryListSchema, noRefs: true }).trimEnd())
    group = []
  }
  for (let index = 0; index < composed.length; index += 1) {
    const record = provenance[index]
    if (record === undefined) continue
    const label =
      record.patchedBy.length === 0
        ? record.origin
        : `${record.origin}, patched by ${record.patchedBy.join(', ')}`
    if (label !== currentLabel) {
      flush()
      currentLabel = label
    }
    group.push(composed[index])
  }
  flush()
  return `${lines.join('\n')}\n`
}
