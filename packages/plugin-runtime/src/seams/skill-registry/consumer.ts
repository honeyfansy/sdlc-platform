/**
 * skillRegistryConsumer — skill 实体 + 组合 seam 三件套之三：Consumer（插件）。
 *
 * 通过静态元数据 `inject: ['skills']` 声明依赖：fiber 会等到 `ctx.skills` 可用
 * （Provider 注册完成）才启动。apply 里演示：
 *   1) list() —— 打印 SK-01~SK-07 全部 7 个 SK 实体（注册表真实化，来自注册表
 *      而非 prompt）；
 *   2) 关键演示 resolveByStage('develop') / resolveByStage('requirement') —— StageHandler 按
 *      skill 路由（stage → skill → handler 分派）：返回该 stage 对应的 skill
 *      （stage 专属 + 跨阶段层 SK-06/SK-07 随行）；
 *   3) 保留 resolve(dimensions) 组合演示 —— 一个需求挂多个能力包（与按 stage
 *      路由并存的两条寻址路径）。
 *
 * ── G-10a 边界 ────────────────────────────────────────────────────────────────
 * 本 seam 只提供 skill 注册表真实化（注册 + 解析 + 列出）；orc-flow / worker 侧的
 * 路由接线（消费 StageConfig.agent + 分派执行）属 G-10 后续，本 seam 不实现。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'

export const skillRegistryConsumer: Plugin.Object = {
  name: 'skill-registry-consumer',
  inject: ['skills'],
  async apply(ctx: Context) {
    const registry = ctx.skills

    // 0) Provider 自报标识（可追溯性）
    console.log(`[skill-registry-consumer] ctx.skills provider: ${registry.providerName()}`)

    // 1) 注册表真实化：SK-01~SK-07 全部 7 个 SK 实体
    console.log('[skill-registry-consumer] supported skills (SK-01~SK-07):')
    for (const skill of registry.list()) {
      console.log(
        `[skill-registry-consumer]   ${skill.name.padEnd(42)} stage=${skill.stage ?? '-'} id=${skill.id} agent=${skill.agent} lint=[${skill.lintRules.join(', ')}] test=${skill.testFramework ?? '-'} coverage=${skill.coverageFloor ?? '-'} artifacts=[${skill.artifactTypes.join(', ')}]`,
      )
    }

    // 2) 关键演示：StageHandler 按 skill 路由 —— stage → skill → handler 分派
    for (const stageId of ['develop', 'requirement']) {
      const routed = registry.resolveByStage(stageId)
      const primary = routed.filter((s) => s.stage !== '*').map((s) => s.id).join(', ') || '-'
      const cross = routed.filter((s) => s.stage === '*').map((s) => s.id).join(', ') || '-'
      console.log(
        `[skill-registry-consumer] resolveByStage('${stageId}') -> ${routed.length} 个 skill（stage 专属: ${primary}；跨阶段层随行: ${cross}）`,
      )
      for (const skill of routed) {
        const tag = skill.stage === '*' ? '[跨阶段层]' : '[stage 专属]'
        console.log(
          `[skill-registry-consumer]   ${tag} ${skill.name} (stage=${skill.stage}, agent=${skill.agent}, promptRef=${skill.promptRef ?? '-'}, lint=[${skill.lintRules.join(', ')}], test=${skill.testFramework ?? '-'}, coverageFloor=${skill.coverageFloor ?? '-'}, artifacts=[${skill.artifactTypes.join(', ')}])`,
        )
      }
    }

    // 3) 保留：维度组合解析（与按 stage 路由并存）
    const combo = registry.resolve(['development', 'testing'])
    console.log(
      `[skill-registry-consumer] resolve(['development','testing']) -> ${combo.length} 个 skill（组合：一个需求挂多个能力包）`,
    )
    for (const skill of combo) {
      console.log(
        `[skill-registry-consumer]   - ${skill.name} (dimensions=[${skill.dimensions.join(', ')}], stage=${skill.stage ?? '-'})`,
      )
    }

    console.log('[skill-registry-consumer] ok')
  },
}

export default skillRegistryConsumer
