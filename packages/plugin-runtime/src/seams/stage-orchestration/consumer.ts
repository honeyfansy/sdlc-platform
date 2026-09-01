/**
 * stageOrchestrationConsumer — 阶段编排 seam 三件套之三：Consumer（插件）。
 *
 * 通过静态元数据 `inject: ['stageOrchestration']` 声明依赖：fiber 会等到
 * `ctx.stageOrchestration` 可用（Provider 注册完成）才启动。apply 里演示 4 个
 * 设计点（对应 stage-node/stage-config 的契约变更骨架示范，真实落地字段迁入
 * contracts schema，本 seam 作为运行时装配）：
 *   1) 回退阶段点：打印 `rejectTarget('test') === 'develop'` —— 测试失败回退开发，
 *      而非回退 code-review（rejectToStepKey 可查、可校验）；
 *   2) 产物血缘：沿 basedOn 从 test 回溯到 dev 打印 based_on 链
 *      （代码 → 审查记录 → 测试报告），链尾 = 最终反馈（测试报告），
 *      中间产物（审查记录）经 resolve('code-review') 可单独查；
 *   3) prev/post hook：list 打印每阶段的 prevHooks / postHooks（声明），再对
 *      test / dev / code-review 跑 runPostHooks 演示系统级门禁执行（确定性，
 *      不依赖 LLM，也不塞进 agent prompt）；
 *   4) agent + prompt：list 打印每阶段的 agent（执行体 provider id）+ promptRef。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'

/** 产物血缘标签（真实落地随 stage-node 契约下沉；这里仅作演示可读性）。 */
const artifactLabels: Record<string, string> = {
  develop: 'source-code（代码产物）',
  'code-review': 'review-record（审查记录）',
  test: 'test-report（测试报告）',
}

/** 含 console.log 的代码片段（命中 lint:no-console 门禁）。 */
const dirtySource = [
  'export function greet(name: string): string {',
  '  console.log(`hello ${name}`)',
  '  return `hello ${name}`',
  '}',
].join('\n')

export const stageOrchestrationConsumer: Plugin.Object = {
  name: 'stage-orchestration-consumer',
  inject: ['stageOrchestration'],
  async apply(ctx: Context) {
    const runtime = ctx.stageOrchestration

    // 0) Provider 自报标识（可追溯性）
    console.log(`[stage-orchestration-consumer] ctx.stageOrchestration provider: ${runtime.providerName()}`)

    // 1) 三阶段合并配置（agent + promptRef + 回退 + hooks + 产物血缘 basedOn）
    console.log('[stage-orchestration-consumer] stages (agent / promptRef / basedOn / hooks):')
    for (const config of runtime.list()) {
      console.log(
        `[stage-orchestration-consumer]   ${config.stageId.padEnd(11)} agent=${config.agent.padEnd(15)} promptRef=${config.promptRef.padEnd(18)} basedOn=${config.basedOn ?? '∅'} rejectToStepKey=${config.rejectToStepKey ?? '-'}`,
      )
      console.log(
        `[stage-orchestration-consumer]     prevHooks=[${config.prevHooks.join(', ') || '-'}] postHooks=[${config.postHooks.join(', ') || '-'}]`,
      )
    }

    // 2) 设计点 1 —— 回退阶段点：rejectTarget('test') === 'develop'
    const testReject = runtime.rejectTarget('test')
    console.log(`[stage-orchestration-consumer] rejectTarget('test') = '${testReject}' （测试失败回退开发，而非回退 code-review）`)
    console.log(`[stage-orchestration-consumer] rejectTarget('code-review') = '${runtime.rejectTarget('code-review') ?? 'undefined'}'（未声明回退）`)

    // 3) 设计点 2 —— 产物血缘 based_on 链：dev → code-review → test，中间产物可单独查
    const tail = 'test'
    const chain: string[] = []
    let cursor: string | undefined = tail
    while (cursor !== undefined) {
      chain.push(cursor)
      cursor = runtime.resolve(cursor)?.basedOn
    }
    console.log(`[stage-orchestration-consumer] based_on 链（最终反馈 = ${tail} 的 ${artifactLabels[tail] ?? tail}）：`)
    for (const stageId of chain) {
      console.log(
        `[stage-orchestration-consumer]   ${stageId} -> ${artifactLabels[stageId] ?? stageId} (basedOn=${runtime.resolve(stageId)?.basedOn ?? '∅'})`,
      )
    }
    const review = runtime.resolve('code-review')
    console.log(
      `[stage-orchestration-consumer] 中间产物可单独查: resolve('code-review') -> ${artifactLabels['code-review'] ?? 'code-review'} (promptRef=${review?.promptRef})`,
    )

    // 4) 设计点 3 —— post 门禁系统级执行（确定性，按 config.postHooks 汇总 violations）
    const pass = await runtime.runPostHooks('test', ['test-report.xml', 'coverage: 87%'])
    console.log(`[stage-orchestration-consumer] runPostHooks('test', [test-report.xml, coverage: 87%]) ok=${pass.ok} violations=${JSON.stringify(pass.violations)}`)

    const block = await runtime.runPostHooks('test', ['test-report.xml', 'coverage: 62%'])
    console.log(`[stage-orchestration-consumer] runPostHooks('test', [test-report.xml, coverage: 62%]) ok=${block.ok} violations=${JSON.stringify(block.violations)}  ← 覆盖率门禁拦截，打回走 rejectTarget→'develop'`)

    const devGate = await runtime.runPostHooks('develop', [])
    console.log(`[stage-orchestration-consumer] runPostHooks('develop', []) ok=${devGate.ok} violations=${JSON.stringify(devGate.violations)}  ← 产物非空门禁`)

    const lintGate = await runtime.runPostHooks('code-review', [dirtySource])
    console.log(`[stage-orchestration-consumer] runPostHooks('code-review', [dirtySource]) ok=${lintGate.ok} violations=${JSON.stringify(lintGate.violations)}  ← 确定性 lint 门禁`)

    console.log('[stage-orchestration-consumer] ok')
  },
}

export default stageOrchestrationConsumer
