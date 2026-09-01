/**
 * hookRuntimeConsumer — 「hook 执行」seam 三件套之三：Consumer（插件）。
 *
 * 通过静态元数据 `inject: ['hooks']` 声明依赖：fiber 会等到 `ctx.hooks` 可用
 * （Provider 注册完成）才启动。apply 里演示 contracts `prevHooks` / `postHooks`
 * 字段的运行时执行器如何工作（确定性、系统级、可阻断，不依赖 LLM）：
 *   1) list() —— 打印已注册 hook 的 id + phase（证明 hook 是声明式注册的，
 *      按 phase 分派，而不是写死在 agent prompt 里）；预置 6 个：3 个基础
 *      （lint/coverage/pre:upstream）+ 3 个门禁（gate:l1/l2/l3，缺口③）；
 *   2) runHooks('pre', ...) 空产物 —— pre hook 实际执行：`pre:upstream-artifacts`
 *      判定「上游产物缺失」违规，ok=false（可阻断阶段启动）；
 *   3) runHooks('post', ...) 脏输入 —— 多违规汇总：`coverage:floor-80` 命中
 *      62% < 80% + `lint:no-console` 命中 console.log + 门禁 hook（gate:l1 缺
 *      metaHeader 字段、gate:l2 缺 repo/branch/架构 schema 声明、gate:l3 标记
 *      可追溯性风险），ok=false（覆盖 contracts postHooks 的「门禁/覆盖率，可阻断」语义）；
 *   4) runHooks 干净输入 —— 带完整产物元信息头（type/stage/generated_at/
 *      contractVersion + based_on + repo/branch）→ 覆盖率 87% + 无 console 源码
 *      + 三层门禁全过 → 零违规、ok=true（门禁通过路径）；pre 干净输入 →
 *      上游产物就位 ok=true。
 *
 * 真实落地时这些调用发生在 orc-flow 的 runStage：产物生成前跑 pre hooks、
 * 生成后跑 post hooks，任一不 ok 即 GATE_BLOCKED（见 definition/provider 文件头）。
 */
import { Context, type Plugin } from '@deepseek-ai/cordis'

export const hookRuntimeConsumer: Plugin.Object = {
  name: 'hook-runtime-consumer',
  inject: ['hooks'],
  async apply(ctx: Context) {
    const runtime = ctx.hooks

    // 0) Provider 自报标识（可追溯性）
    console.log(`[hook-runtime-consumer] ctx.hooks provider: ${runtime.providerName()}`)

    // 1) 已注册 hook（id + phase）—— 声明式注册，按 phase 分派
    console.log('[hook-runtime-consumer] registered hooks (phase / id):')
    for (const hook of runtime.list()) {
      console.log(`[hook-runtime-consumer]   phase=${hook.phase.padEnd(4)} id=${hook.id}`)
    }

    // 2) pre hook 实际执行 + 可阻断：空上游产物 → 「上游产物缺失」违规
    const preBlock = await runtime.runHooks('pre', 'develop', { artifacts: [] })
    console.log(
      `[hook-runtime-consumer] runHooks('pre','develop',{artifacts:[]}) ok=${preBlock.ok} violations=${JSON.stringify(preBlock.violations)}  ← pre hook 执行：上游产物缺失，阻断阶段启动`,
    )

    // 3) post 多违规（coverage + lint + 门禁 hook）：62% < 80 且源码含 console.log，
    //    且产物缺 metaHeader 字段（gate:l1）、缺 repo/branch/架构 schema 声明（gate:l2）、
    //    缺 based_on 触发可追溯性风险标记（gate:l3）—— 汇总多条违规，ok=false
    const postBlock = await runtime.runHooks('post', 'develop', {
      artifacts: ['coverage: 62%'],
      source: 'console.log(1)',
    })
    console.log(
      `[hook-runtime-consumer] runHooks('post','develop',{artifacts:['coverage: 62%'],source:'console.log(1)'}) ok=${postBlock.ok} violations=${JSON.stringify(postBlock.violations)}  ← post 多违规：coverage+lint+gate:l1/l2/l3，可阻断`,
    )

    // 4) 干净输入通过路径：产物带完整元信息头（type/stage/generated_at/contractVersion +
    //    based_on + repo/branch）→ 覆盖率 87% ≥ 80、源码无 console、三层门禁全过 → 零违规 ok=true
    const clean = await runtime.runHooks('post', 'develop', {
      artifacts: [
        [
          'type: test-case',
          'stage: develop',
          'generated_at: 2026-08-29T10:00:00Z',
          'contractVersion: 1.0.0',
          'based_on: {"requirement":"REQ-001"}',
          'coverage: 87%',
          'repo: git@github.com:dlc/demo.git',
          'branch: main',
        ].join('\n'),
      ],
      source: 'export const add = (a: number, b: number): number => a + b',
    })
    console.log(
      `[hook-runtime-consumer] runHooks('post','develop',{artifacts:[metaHeader 完整],source:'clean'}) ok=${clean.ok} violations=${JSON.stringify(clean.violations)}  ← 干净通过（含 gate:l1/l2/l3）`,
    )

    // 5) pre 通过路径：上游产物就位 → ok=true
    const prePass = await runtime.runHooks('pre', 'develop', { artifacts: ['develop.snapshot.json'] })
    console.log(
      `[hook-runtime-consumer] runHooks('pre','develop',{artifacts:['develop.snapshot.json']}) ok=${prePass.ok} violations=${JSON.stringify(prePass.violations)}  ← pre 通过：上游产物就位`,
    )

    console.log('[hook-runtime-consumer] ok')
  },
}

export default hookRuntimeConsumer
