# ADR: plugin-runtime — Cordis 式插件化运行时地基

- 状态：**已接受（Implemented）** — 本 ADR 与 `packages/plugin-runtime/` 一同落地
- 日期：2026-08
- 关联：DSH（deepseek-ai/deepseek-harness）的 `app-boot` / `cordis-plugin-*` / seam 三件套；
  sdlc-platform 现有 `packages/{api,orc-flow,org,orc-gate,observability,...}`（并行演进区，本 ADR 不动它们）

## 1. 为什么引入 Cordis

### 现状与痛点

sdlc-platform 目前是「TS 接口 + 组合根手动接线」：`api` 是组合根，用 import 把
`orc-flow` / `orc-gate` / `orc-human` / `observability` 等装配起来。替换一个能力
（例如把本地门禁换成 OPA 门禁、把本地 sidecar 换成远端沙箱）意味着：

- 改组合根代码、改依赖矩阵（AT-1）、重新编译、重新发版；
- 消费方与实现方在编译期互相咬合，阶段间仍是人工缝合（Level 2 的矛盾点）。

目标是证明「**运行时插件系统**」能落地：组合变成**数据**（YAML patch 层），
替换能力 = 加一行/改一行配置，不动内核代码。

### 为什么是 Cordis

| 候选 | 结论 |
|---|---|
| 自研 DI / 手写事件总线 | 重复造轮子，且不会比 DSH 里已被生产验证的语义更完整 |
| NestJS / 其它重量级框架 | 侵入性强，与现有扁平包结构冲突，心智负担大 |
| **Cordis（vendor 方式）** | 语义刚好覆盖需求，且 DSH 已经把它打磨到生产级 |

选用 Cordis 的关键语义（全部由本地 vendor 包提供，见 §3）：

- **插件 = 函数 / 类 / `{apply}` 对象**，静态元数据 `name` / `Config` / `inject` / `provide`；
- `ctx.plugin()` 产生 Fiber；**`inject` 声明依赖，服务就绪才启动** —— 加载顺序由依赖表达，
  不手排启动序列；
- **Service 子类 `super(ctx, 'name')` 即注册 `ctx.<name>`**，fiber 卸载自动撤销 —— 注册是可逆副作用；
- **patch 组合语义**：按 id 寻址、整值替换 config（不合并）、`insert` 插根/进 group、
  `disabled: true` 停用、`!!js expr` 惰性求值 —— 组合是数据，可离线复算（dump-config）。

### 引入方式：本地 vendor（不依赖 registry）

- 从 DSH 发布形态复制 `@deepseek-ai/{cordis,cordis-plugin-loader,cordis-plugin-include,
  cordis-plugin-group,cosmokit}` 与 `@standard-schema/spec` 到
  `packages/plugin-runtime/vendor/`，改写各 package.json 的依赖为 `file:` 相对引用，
  plugin-runtime 以 `file:./vendor/...` 引用 —— 全部本地解析，registry 只补
  `tsx` / `js-yaml` / `@types/*` 这类公共稳定包；
- 不破坏根 `pnpm-workspace.yaml`（`packages/*` 自动纳入新包），`pnpm-lock.yaml` 仅追加
  新包条目 + 一处良性的 vite peer 变体重解析（见 §6）。

## 2. 核心 vs 可插拔：seam 四问

一个能力到底该进「固定内核」还是做成「可替换 seam」，用四个问题判定（都答是才做 seam）：

1. **多实现性**：现在或可预见的将来，是否存在 ≥2 种合理实现/后端？
   只有一种实现且永远唯一的（如事件日志格式），不必 seam。
2. **消费方解耦**：是否有多处消费方只依赖接口契约、不关心后端是谁，且换后端要求消费方零改动？
   只有一个消费者、且和实现同包演进的，直接调用即可。
3. **边界跨越**：该能力是否被多个独立演进模块消费（跨包 / 跨团队 / 跨 SDLC 阶段）？
   只在本包内部使用的，拆 seam 只增加间接层。
4. **可替换可验证**：替换能否在**组合层**（patch 换一行）完成、不动内核代码，并且差异可由
   dump-config / 激活审计这类离线工具验证？

判定结论：满足四问的能力 → seam 三件套（Definition 声明 `ctx.<key>` + Provider 实现即注册 +
Consumer `inject` 使用）；不满足 → 留在内核。**内核不是「不被 patch 的东西」，而是「四问答否、
不值得 seam 化的东西」** —— 这也正是 DSH「不存在需要打补丁的特权内核」的本地化表述。

本次落地的 `execution` seam 就是四问的最小样例：多实现（mock 现在、真实编排引擎将来）、
消费方只依赖 `runStage` 契约、跨阶段（requirements→testing 都要用）、可替换可验证
（demo patch 换一行即可换 Provider）。

## 3. 最小内核四块

`packages/plugin-runtime/src/` 只保留四块：

| 块 | 文件 | 职责 |
|---|---|---|
| **boot** | `boot.ts` | `new Context → ctx.plugin(Loader) → 注册 cordis:include/cordis:group builtin → mountRootInclude → await loader.await() → 激活审计`（对齐 DSH `app-boot` 的 `boot()` 核心 60 行） |
| **patch 组合语义** | `dump-config.ts`（复用 include 的 `entryListSchema`/`applyEntryPatches`） | 组合即数据：patch 按 id 寻址 / 整值替换 / insert / disabled / `!!js`；dump 与 boot 走同一条算法，永不漂移 |
| **seam 三件套约定** | `seam-example/execution.ts` + `provider-mock.ts` + `consumer.ts` | Definition（抽象 Service 子类，`super(ctx,'execution')`）+ Provider（加载即注册）+ Consumer（`inject:['execution']`） |
| **治理工具** | `cli.ts`（`--dump-config` / `--boot`）+ 激活审计 | 离线可加载 YAML 输出、启动失败点名（pending 缺哪些服务 / failed 抛原始堆栈）、与 AT-1 边界规则兼容 |

配套 `config/`：`empty.cordis.yml`（空 profile 根，对齐 DSH profile 的 `cordis.yml`）+
`demo.cordis.patch.yml`（insert Provider + Consumer 的 demo 组合层）。

## 4. 验证结果（本次闭环）

```sh
# 离线组合树：!!js 原样打印不求值，输出可再加载
pnpm --filter @dlc/plugin-runtime exec tsx src/cli.ts --dump-config

# 真实 boot：Provider 注册 ctx.execution → Consumer inject 到 → runStage 成功
pnpm --filter @dlc/plugin-runtime exec tsx src/cli.ts --boot
# [execution-consumer] ctx.execution available: function (execution)
# [execution-consumer] runStage -> {"ok":true,"provider":"mock",...}
# [cli] seam closed: ctx.execution resolved on root context

# 负例：pending 点名缺服务 / failed 抛原始堆栈（激活审计生效）
```

## 5. 后续迁移路径：把 orc-flow / sidecar / 门禁 / 观测 seam 化

按「Definition 包（纯契约）→ Provider 包（现有实现包实现接口并以插件身份注册）→
Consumer 改 inject → patch 组合层接线 → dump 验证」的固定步骤推进，每步保持
「内核四块不动、只加 seam 三件套」：

1. **门禁（Gate）seam** — `ctx.gates`：现有 L1 脚本 / L2 规则引擎 / L3 LLM 标志各是一个
   Provider 注册到同一 seam；`orc-gate` 作为 Definition + 组合编排者，Consumer（api）只
   调 `runGate(stage, artifact)`。天然契合 cordis 的 `bail`/`serial` 分发语义。
2. **观测（Observability）seam** — `ctx.telemetry`：现有 `observability` 包作为 Provider 之一，
   指标采集 / 异常检测可作为追加 Provider；Consumer（api/worker）不再直接依赖具体上报后端。
3. **orc-flow seam** — `ctx.flowEngine`：Definition 声明 `runFlow`/`resumeFlow` 契约，
   现有 `flow-engine.ts` 实现包作为 Provider 注册；Consumer（api）改 inject。这一步把
   编排层本身变成可替换实现，为「多编排策略并存」铺路。
4. **sidecar seam** — `ctx.sidecarRuntime`：对标 DSH `ctx.subprocess` 的 Definition 形态
   （spawn / stdio / 生命周期契约），Python sidecar 的调用方变成 Consumer；本地进程与
   远端沙箱两种 Provider 可共存。这一步同时解决 sidecar 的「打包分发」与「替换远端」两个问题。

兼容策略：每个 seam 化步骤都先**并线**（组合根仍可直呼旧实现，新 Consumer 走 inject），
patch 层默认给出「沿用现有实现」的组合，直到消费方全部切换后把直呼路径删掉；
切换全程用 `--dump-config` 验证组合、用激活审计验证无 pending/failed。

## 6. 遗留问题与边界

- **tsx-dev 形态**：demo patch 的行名是相对 `config/` 的 `../src/*.ts`（loader 经 file URL
  直接 import，tsx 加载）。产物形态需把行名换成 `dist/*.js`（或后续给包加 exports 子路径 +
  构建产物，再改回裸名/子路径）。本阶段明确「tsx 直跑」即可。
- **未 vendor** `node-addon-require-builtin`（loader 的 optional peer，代码里 try/catch
  守卫，缺失时 `ctx.loader.internal` 为 undefined，裸包名条目回退 Node ESM 解析）；
  如需在生产里用裸包名条目，补 vendor 或注册 builtin。
- **未接** HMR / 用户 patch 层 / fail-loud 进程守卫 / profile 管理 —— 属于产品外壳职责，
  后续按 DSH `app-boot` 补齐即可，内核四块不需要改。
- **pnpm-lock 副作用**：`vite@8.2.2(@types/node@24.13.3)` → `vite@8.2.2(@types/node@24.13.3)(tsx@4.23.13)`
  是同版本 peer 变体重解析（tsx 是 vite 的 optional peer），无版本升降，对现有包无影响；
  已在验证中确认根 `pnpm lint` 全绿。
- **并行冲突区**：本 ADR 与 `packages/plugin-runtime/` 之外，未改动
  `packages/{api,orc-flow,org,...}`、`apps/web` 与根配置（`pnpm-workspace.yaml` 未动，
  `eslint.config.js` 未动 —— 新包未列入 AT-1 矩阵时规则自动放行，属于叶子包）。
