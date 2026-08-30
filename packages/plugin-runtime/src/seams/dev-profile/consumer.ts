/**
 * devProfileConsumer — 开发 profile seam 三件套之三：Consumer（插件）。
 *
 * 通过静态元数据 `inject: ['devProfiles']` 声明依赖：fiber 会等到
 * `ctx.devProfiles` 可用（Provider 注册完成）才启动。apply 里演示三件事：
 *   1) list() —— 列出支持的语言（证明 profile 可声明、可枚举）；
 *   2) resolve('typescript') —— 取回该语言的规范/单测/覆盖率配置（证明配置
 *      从 AI prompt 抽离成了可查询的声明式数据）；
 *   3) checkLint('typescript', source) —— 对一段含 console.log 与 TODO 的源码做
 *      确定性规范门禁，打印违规（no-console / no-todo / no-unused），再用一段
 *      干净源码证明门禁通过路径（ok: true）。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'

/** 含 console.log + TODO + 未使用变量的 TypeScript 源码（命中 ts-default 的全部规则）。 */
const dirtySource = [
  'export function greet(name: string): string {',
  '  // TODO: add i18n support',
  '  console.log(`hello ${name}`)',
  '  const unusedVar = 42',
  '  return `hello ${name}`',
  '}',
].join('\n')

/** 干净源码：不应命中任何规则（ok 应为 true）。 */
const cleanSource = [
  'export function add(a: number, b: number): number {',
  '  return a + b',
  '}',
].join('\n')

export const devProfileConsumer: Plugin.Object = {
  name: 'dev-profile-consumer',
  inject: ['devProfiles'],
  async apply(ctx: Context) {
    const registry = ctx.devProfiles

    // 1) 支持的语言列表（来自注册表，而非 prompt）
    const languages = registry.list().map((p) => p.language).join(', ')
    console.log(`[dev-profile-consumer] supported languages: ${languages}`)

    // 2) 声明式配置查询：语言 → 规范/单测/覆盖率
    for (const profile of registry.list()) {
      console.log(
        `[dev-profile-consumer]   ${profile.language.padEnd(10)} lint=[${profile.lintRules.join(', ')}] test=${profile.testFramework} coverageFloor=${profile.coverageFloor}%`,
      )
    }

    // 3) 确定性规范门禁：脏源码 → 违规（no-console / no-todo / no-unused）
    const dirty = registry.checkLint('typescript', dirtySource)
    console.log(`[dev-profile-consumer] checkLint('typescript', dirty) ok=${dirty.ok}`)
    for (const violation of dirty.violations) {
      console.log(`[dev-profile-consumer]   violation: ${violation}`)
    }

    // 4) 门禁通过路径：干净源码 → 零违规
    const clean = registry.checkLint('typescript', cleanSource)
    console.log(`[dev-profile-consumer] checkLint('typescript', clean) ok=${clean.ok} violations=${JSON.stringify(clean.violations)}`)

    console.log('[dev-profile-consumer] ok')
  },
}

export default devProfileConsumer
