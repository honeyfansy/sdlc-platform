/**
 * skillRegistryConsumer — skill 实体 + 组合 seam 三件套之三：Consumer（插件）。
 *
 * 通过静态元数据 `inject: ['skills']` 声明依赖：fiber 会等到 `ctx.skills` 可用
 * （Provider 注册完成）才启动。apply 里演示：
 *   1) list() —— 打印支持的 skill（证明 skill 可声明、可枚举）；
 *   2) 关键演示 resolve(['frontend','backend']) —— 返回 2 个 skill（组合）：
 *      frontend-web + backend-api 并存，说明「一个需求挂多个 skill 组合，不定制
 *      全栈 skill」（定制合并会组合爆炸：N 个维度 → 2^N 种定制）；
 *   3) 反例对照 resolve(['fullstack']) —— 返回 frontend-backend（标注反例，
 *      不推荐定制合并的「前端+后台全栈 skill」）。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'

export const skillRegistryConsumer: Plugin.Object = {
  name: 'skill-registry-consumer',
  inject: ['skills'],
  async apply(ctx: Context) {
    const registry = ctx.skills

    // 0) Provider 自报标识（可追溯性）
    console.log(`[skill-registry-consumer] ctx.skills provider: ${registry.providerName()}`)

    // 1) 支持的 skill 列表（来自注册表，而非 prompt）
    console.log('[skill-registry-consumer] supported skills:')
    for (const skill of registry.list()) {
      console.log(
        `[skill-registry-consumer]   ${skill.id.padEnd(18)} dims=[${skill.dimensions.join(', ')}] lang=${skill.language ?? '-'} agent=${skill.agent} lint=[${skill.lintRules.join(', ')}] test=${skill.testFramework ?? '-'} tools=[${skill.tools.join(', ')}]`,
      )
    }

    // 2) 关键演示：组合 —— 一个需求既有前端又有后台 → 挂 2 个 skill 并存
    const combo = registry.resolve(['frontend', 'backend'])
    console.log(`[skill-registry-consumer] resolve(['frontend','backend']) -> ${combo.length} 个 skill（组合）`)
    for (const skill of combo) {
      console.log(
        `[skill-registry-consumer]   - ${skill.id} (dimensions=[${skill.dimensions.join(', ')}], agent=${skill.agent})`,
      )
    }
    console.log(
      '[skill-registry-consumer]   说明：一个需求挂多个 skill 组合（前端 skill + 后台 skill 并存），不定制「前端+后台全栈 skill」（组合爆炸）',
    )

    // 3) 反例对照：定制合并的 fullstack skill（仅作标注，不推荐）
    const anti = registry.resolve(['fullstack'])
    console.log(`[skill-registry-consumer] resolve(['fullstack']) -> ${anti.length} 个 skill`)
    for (const skill of anti) {
      console.log(
        `[skill-registry-consumer]   - ${skill.id}（反例：定制合并 skill，N 个维度 → 2^N 种定制，组合爆炸；不推荐）`,
      )
    }

    console.log('[skill-registry-consumer] ok')
  },
}

export default skillRegistryConsumer
