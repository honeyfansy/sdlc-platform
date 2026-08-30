/**
 * devLoopConsumer — AI 小循环 seam 三件套之三：Consumer（插件）。
 *
 * 通过静态元数据 `inject: ['devLoop']` 声明依赖：fiber 会等到 `ctx.devLoop`
 * 可用（Provider 注册完成）才启动。apply 里演示两条路径：
 *   1) 一次通过：注入的 ctx.devLoop（缺省判定 review/test 均通过）→ iterations=1、
 *      ok=true、steps=[implement, review, test]、backToSpec=false；
 *   2) review 失败回流 → 重试 → 超 maxIterations → backToSpec=true：用
 *      reviewPass=false 的 Provider 实例跑（review 持续失败，回流重试 3 轮后
 *      触发严重失败 Back to Spec，提请人工）；
 *   2') 对照：同一失败但 backToSpecOn='never' → 不回 Spec（仅记录失败）。
 *
 * 路径 2 / 2' 直接构造 `DefaultDevLoopRuntime`（构造参数注入 reviewPass=false，
 * 确定性判定，不用 Math.random）。注意：Service 子类构造即注册服务名，同一个 ctx
 * 上 `ctx.devLoop` 已被 patch 加载的 Provider 注册，再构造同服务会冲突
 * （service "devLoop" has been registered）——故演示实例建在**全新根 Context** 上
 * （cordis 子上下文共享父 reflect store，亦会冲突），跑完即 dispose。真实落地
 * review / test 判定来自独立 Reviewer / gate-l3 / 测试执行体（见 provider.ts 文件
 * 末尾「真实落地路径」），本 Consumer 只消费 `ctx.devLoop` 的同一 run 契约。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'
import type { DevLoopRunResult } from './definition.js'
import { DefaultDevLoopRuntime } from './provider.js'

export const devLoopConsumer: Plugin.Object = {
  name: 'dev-loop-consumer',
  inject: ['devLoop'],
  async apply(ctx: Context) {
    const runtime = ctx.devLoop
    console.log(`[dev-loop-consumer] ctx.devLoop provider: ${runtime.providerName()}`)

    // 路径① —— 一次通过：注入的 ctx.devLoop（缺省判定均通过），三步全过。
    const pass = await runtime.run({ maxIterations: 3, backToSpecOn: 'review-fail' })
    printRun('[dev-loop-consumer] 一次通过（implement→review→test 全过）', pass)

    // 路径② —— review 持续失败 → 回流重试 → 超 maxIterations → 严重失败 Back to Spec。
    // 注入 reviewPass=false（确定性失败判定；真实落地该判定来自独立 Reviewer / gate-l3）。
    const failCtx = new Context()
    const failing = new DefaultDevLoopRuntime(failCtx, { reviewPass: false })
    const backToSpec = await failing.run({ maxIterations: 3, backToSpecOn: 'review-fail' })
    printRun('[dev-loop-consumer] review 失败→回流重试→超限', backToSpec)
    await failCtx.fiber.dispose()

    // 对照 —— 同一失败但 backToSpecOn='never'：超限也不回 Spec（仅记录，人工另行决策）。
    const neverCtx = new Context()
    const neverBack = new DefaultDevLoopRuntime(neverCtx, { reviewPass: false })
    const neverResult = await neverBack.run({ maxIterations: 3, backToSpecOn: 'never' })
    printRun("[dev-loop-consumer] 对照：同一失败但 backToSpecOn='never'", neverResult)
    await neverCtx.fiber.dispose()

    console.log('[dev-loop-consumer] ok')
  },
}

/** 格式化打印一次小循环的结果（ok / iterations / steps 轨迹 / backToSpec）。 */
function printRun(label: string, result: DevLoopRunResult): void {
  console.log(
    `[dev-loop-consumer] ${label}: ok=${result.ok} iterations=${result.iterations} backToSpec=${result.backToSpec}`,
  )
  console.log(`[dev-loop-consumer]   steps: ${result.steps.join(' → ')}`)
}

export default devLoopConsumer
