# sdlc-platform 开发指南（P1~P7 模块开发必读）

> 本文件是 P1~P7 各模块 subagent 的共同开发依据。先读本文件，再按你的模块 spec 动手。
> 冻结基线 commit：`d8e21af`（S0 契约冻结 + S0.5 内部接缝冻结）。

## 1. 仓库布局（monorepo：pnpm workspace + turbo）

```
sdlc-platform/
├── packages/
│   ├── contracts/            # 数据契约（20 schema + 生成类型 + L1 ajv 校验）—— 冻结，只读
│   ├── contracts-internal/   # 编排层内部接缝（7 个服务接口，纯类型）—— 冻结，只读
│   ├── orc-flow/             # P1 M-ORC-01 流程引擎（你实现其中之一）
│   ├── orc-config/           # P2 M-ORC-05 配置管理
│   ├── orc-gate/             # P3 M-ORC-02 门禁编排
│   ├── orc-human/            # P4 M-ORC-03 人工把关
│   ├── orc-artifact/         # P5 M-ORC-04 产物契约库
│   ├── observability/        # P7 M-XCUT-01 观测横切
│   ├── api/                  # 应用层控制面（Fastify）—— 组合根，集成阶段再动
│   ├── worker/               # Temporal worker —— 组合根，集成阶段再动
│   └── sidecar/              # P6 Python 边车（独立项目，排除出 pnpm workspace）
├── eslint.config.js          # 依赖边界规则（AT-1）—— 冻结，勿改
├── tsconfig.base.json        # 根 TS 配置
├── turbo.json
└── package.json
```

## 2. 依赖边界（AT-1，硬约束，eslint + arch:check 双强制）

**每个 orc-* / observability 包只能 import：**
- `@dlc/contracts`（数据类型 + L1 校验器）
- `@dlc/contracts-internal`（服务接口，纯类型，`import type`）

**绝对禁止：**
- import 任何其他 orc-* 包的实现（如 orc-gate 不能 import orc-artifact）
- 相对导入越出本包目录（跨包访问必须走 `@dlc/*` 公共入口）
- 修改 `contracts/`、`contracts-internal/`、`eslint.config.js`、`turbo.json`、根 `package.json`、`pnpm-workspace.yaml` 中已冻结的内容

**组合模型（依赖倒置）：** 你的模块通过**构造器注入**接收依赖接口实例。单测用内存 mock 实现接口，不 import 其他包。

## 3. 数据契约类型（@dlc/contracts，已生成，禁止手改）

`packages/contracts/src/generated/types.ts` 导出 20 个接口，关键类型（import type 使用）：

- `ArtifactRef` `MetaHeader` `PipelineJson` `StageState` `TemplateRef` — 契约#2
- `StageContext` `StageConfig` `StageResult` `Metrics` `Failure` — 契约#1
- `GateConfig` `GateReport` — 契约#3
- `HumanGateConfig` `HumanGateDecision` — 契约#4
- `TraceEvent` — 契约#5
- `FlowTemplate` `StageNode` `DependsOn` `StageConfigOverride` — F-1000 数据驱动流程引擎
- `CommandEnvelope` — FR-01 命令信封（approve/reject/request-changes/retry-stage）

L1 校验器：`packages/contracts/src/validate.ts`（`ContractValidator` 单例 + `validateStageResult`）。HTTP 映射：`src/http-mapping.ts`（GATE_BLOCKED 一律 200）。requestId 断言：`src/runtime/assert-request-id.ts`。

## 4. 服务接口（@dlc/contracts-internal，纯类型）

`packages/contracts-internal/src/seams.ts` 定义 7 个接口（你实现其中之一，或消费其中之一）：

| 接口 | 归属模块 | 你 |
|---|---|---|
| `FlowEngine` | orc-flow (P1) | start / retryStage / submitDecision / applyPause |
| `ConfigService` | orc-config (P2) | mergeAndLock / validate / publish / resolveStageConfig |
| `GateChain` | orc-gate (P3) | run / driftCheck |
| `HITLOrchestrator` | orc-human (P4) | requestHumanGate |
| `ArtifactStore` | orc-artifact (P5) | put / resolve / head / delete |
| `ToolExecutor` | sidecar (P6，TS 客户端接口) | executeStage / health |
| `Observability` | observability (P7) | emit / emitBatch / summarize / flush |

**接口冻结**：不得增删改接口方法签名；如发现不合理，在代码里加 `// TODO(seams)` 注释 + 在测试/报告里记录，交给集成阶段主 agent 裁决，不要自行改 contracts-internal。

## 5. 关键架构约束（AT-2~AT-6，务必遵守）

- **AT-2 禁侧读配置库**：orc-gate / orc-human 不得 import orc-config、不得调用配置读取 API。配置只能由 orc-flow(01) 拉取后经 `StageConfig` 下发消费。
- **AT-3 状态机唯一属主 = orc-flow(01)**：只有 orc-flow 能写 `StageState.status/prevStatus/failure/basedOn/l3BlockStreak`、能调用状态转移。orc-gate / orc-human 只出**判定/决策**，不写 StageState。
- **AT-4 边车禁自建锁**：sidecar（Python）不得用 threading.Lock/asyncio.Lock/fcntl/GET_LOCK 等；锁=编排层 DB 租约。
- **AT-5 写命令必须带 requestId**：所有 approve/reject/request-changes/retry-stage 命令走 `CommandEnvelope`（requestId 必填，幂等）。
- **AT-6 GATE_BLOCKED 走 200 业务体**：`StageResult.status` 的 SUCCESS/FAILED/GATE_BLOCKED/NEEDS_REVIEW 都是业务状态，HTTP 层一律 200，不映射 4xx/5xx。

**关键语义（门禁与执行分离，QC-05）：** `GATE_BLOCKED`（门禁拦截）与 `FAILED`（执行失败）严格分离；`GATE_BLOCKED`/`NEEDS_REVIEW` 不触发引擎自动重试，打回走显式 `retry-stage` 信号 / `request-changes`。

## 6. 测试约定

- 测试框架：**vitest**（`import { describe, it, expect } from 'vitest'`）。
- 单测用**内存 mock**（实现 contracts-internal 接口的假实现），不 import 其他 orc 包、不起真实 Temporal/OpenHands/Langfuse/DB。
- 每个包 `pnpm --dir packages/<pkg> test` 必须全绿；`pnpm --dir packages/<pkg> lint` 零错误；`pnpm --dir packages/<pkg> build` 通过。
- 根 `pnpm build` / `pnpm lint` / `pnpm test` 全绿是集成门禁，你只需保证你的包绿 + 不破坏共享文件。

## 7. 开发纪律

1. **只动你自己的包**（`packages/<your-pkg>/`），如需新增依赖加到本包 package.json 后运行 `pnpm install`（不要动根 package.json / lock 全局）。
2. 不要手改 `contracts/src/generated/*`、`contracts/src/schemas/*`、`contracts-internal/*`。
3. 实现一个接口时用 `class XxxImpl implements Xxx` 显式标注（TS 结构检查保证与接缝一致）。
4. 外部系统（Temporal/OpenHands/Langfuse/DB/S3）的**真实接入留到集成阶段**；本阶段把外部依赖隔离在接口后面，用内存/文件系统 stub 即可。
5. 完成后在包根写一份 `REPORT.md`：实现了什么、接口一致性、单测覆盖、遗留 TODO、发现的问题（尤其接缝不合理的点）。

## 8. 参考文档（在文档区，非代码区）

- `../接缝设计-编排层与引擎契约-v0.3.md`（5 契约 + 数据驱动流程引擎 F-1000）
- `../系统架构设计报告-ai-dlc-l2-v1.md`（模块职责 §4.1/§4.2、协作流程 §5）
