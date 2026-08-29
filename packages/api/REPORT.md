# @dlc/api REPORT — B3：组合根 + Fastify HTTP 控制面

> 作者：B3 subagent（应用层后端，集成核心）｜基线：S0 契约冻结 commit `d8e21af`
> 职责：把 P1~P5 + P7 各模块真实实现**装配接线**并对外暴露 HTTP API（M-APP-01 读 / M-APP-02 写）。

## 1. 交付内容（文件清单）

| 文件 | 职责 |
|------|------|
| `src/compose.ts` | 组合根 `assemble(options?)`：依赖倒置装配 6 个服务 + `MockToolExecutor`（M-TOOL-01 接缝实现） |
| `src/app.ts` | `buildApp(deps)`：Fastify 服务 + 8 条路由 + 统一错误映射（404/409/422/500，AT-5/AT-6） |
| `src/http-mapping.ts` | `stageStatusToHttp`：业务状态（契约#1 四值 + 契约#2 七态）一律 200（AT-6） |
| `src/schemas.ts` | 路由 JSON Schema（decisions/retry/artifacts body + 路径参数）；校验失败 → Fastify 400 |
| `src/index.ts` | 公共导出（assemble / buildApp / MockToolExecutor / stageStatusToHttp / schemas） |
| `tests/compose.test.ts` | 组合根装配 + MockToolExecutor + AT-6 映射（9 用例） |
| `tests/app.test.ts` | HTTP 控制面端到端（fastify.inject，20 用例） |
| `tests/helpers.ts` | 测试共享工具（确定性 StageResult / 32-hex requestId / ArtifactRef） |

`package.json` 变更：新增 `fastify@^5.12.1` + 7 个 workspace 依赖（contracts-internal / orc-flow / orc-gate / orc-human / orc-artifact / orc-config / observability）—— 组合根是唯一被 eslint DEP_RULES 放开可 import 全部 orc-* 的出口。

## 2. 组合根装配图（`assemble()`）

```
assemble(options?)
 ├─ ArtifactStoreImpl(new InMemoryStorage())                 M-ORC-04（叶子，Claim Check）
 ├─ ConfigServiceImpl({repository: InMemoryTemplateRepository
 │     + 预置 DEFAULT_TEMPLATE(active)})                     M-ORC-05（叶子；空仓 mergeAndLock 会
 │                                                              TEMPLATE_NOT_FOUND，F-1004）
 ├─ ObservabilityImpl({sink: MemoryJsonlSink()})             M-XCUT-01（叶子；内存 sink 不写文件）
 ├─ GateChainImpl({artifactStore, observability})            M-ORC-02（l3Evaluator 缺省 MockEvaluator）
 ├─ HITLOrchestratorImpl({artifactStore, observability})     M-ORC-03
 ├─ MockToolExecutor（可注入覆写 toolExecutor）               M-TOOL-01（确定性：SUCCESS 零指标；
 │                                                              stageResults 可驱动 FAILED/GATE_BLOCKED）
 └─ FlowEngineImpl({gateChain, hitlOrchestrator, artifactStore,
        configService, toolExecutor, observability})         M-ORC-01（状态机唯一写者 AT-3）
        ↓
 返回 { flowEngine(FlowEngineImpl 具体类), artifactStore, configService, observability, toolExecutor }
```

- `assemble` 为 async：需 `await repository.save(DEFAULT_TEMPLATE)` 完成仓储引导。
- 组合根直接持有 `FlowEngineImpl` 具体实例（可调接口外方法 `getPipeline/isRunning/listRunningWorkflows`，无需改 orc-flow 源码）。
- 可覆写项：`namespace` / `now` / `toolExecutor` / `resolveTemplate`（测试注入确定性执行体用）。

## 3. HTTP 路由表（I-23~I-27 应用化）

| 方法 | 路径 | 入参 | 成功响应 | 非 2xx | 对应接口 |
|------|------|------|----------|--------|----------|
| GET | `/api/v1/health` | — | 200 `{ok:true, service:'@dlc/api'}` | — | I-24 简版 |
| GET | `/api/v1/projects/:projectId/pipeline` | path | 200 `PipelineJson`（pipeline.json 单真相） | 404 未启动 | I-23 |
| GET | `/api/v1/projects/:projectId/running` | path | 200 `{running:boolean}` | — | 观测辅助 |
| POST | `/api/v1/projects/:projectId/start` | path | 200 `{workflowId, alreadyRunning}`（二次 start → `alreadyRunning:true` 不报错） | — | I-08 |
| POST | `/api/v1/stages/:stageId/decisions` | body `SubmitDecisionInput` | 200 `{ok:true}` | 400 schema / 422 requestId 非法 / 404 未知阶段 / 409 状态守卫 | I-25 |
| POST | `/api/v1/stages/:stageId/retry` | body `RetryStageSignal` | 200 `{ok:true}` | 同上 | I-26 |
| POST | `/api/v1/artifacts` | body `ArtifactPutInput` | 200 存储后 `ArtifactRef`（checksum 实算） | 400 schema | I-14（测试写入入口） |
| GET | `/api/v1/artifacts/:artifactId` | path | 200 `{content, checksum}` | 404 不存在 | I-27 |

## 4. AT-6 映射（业务状态一律 200 业务体）

- 业务状态 = 契约#1 `StageResult.status` 四值（SUCCESS/FAILED/GATE_BLOCKED/NEEDS_REVIEW）+ 契约#2 `StageState.status` 七态（pending/in-progress/needs-review/done/blocked/failed/skipped）→ **恒 200**。
- `stageStatusToHttp` 委托 `@dlc/contracts` 的 `mapStageResultToHttp`（权威映射，非 200 即抛错防御）；未知状态抛 `RangeError`。
- HTTP 非 2xx 仅用于协议/校验/域冲突，与业务状态正交：
  - **400** = 请求体/路径参数 schema 校验失败（Fastify Ajv，唯一"宽松"校验入口）；
  - **422** = AT-5 `assertRequestId` 运行时防线（requestId 非 32-hex，FR-01 语义非法）；
  - **404** = 未启动项目（`WorkflowNotFoundError`）/ 未知阶段（`StageNotFoundError`）/ 产物不存在；
  - **409** = 状态守卫拒绝非法转移（`StateGuardError`，如对 pending 阶段提交决策）；
  - **500** = 未预期错误（error handler 记录日志，不泄漏堆栈）。
- 静态防线：`pnpm arch:check` AT-6 行级扫描（业务状态与 4xx 同现即违规）保持 PASS（6/6）。

## 5. 测试（29 用例全绿）

`pnpm --dir packages/api test` → 2 files / 29 tests passed（fastify.inject，无真实端口）：

| 场景 | 断言要点 |
|------|----------|
| start→getPipeline 往返 | workflowId=`dlc:demo-1`；pipeline.projectId/templateRef；prepare=needs-review（HITL 接线生效） |
| 二次 start | `alreadyRunning:true`，同 workflowId，不报错 |
| running 路由 | start 前 false / 后 true |
| submitDecision approve | prepare → done |
| submitDecision reject / request-changes | 打回循环：needs-review → 重执行 → 再挂起；failure.code=REJECTED/REQUEST_CHANGES、attempts=1 |
| AT-5 幂等 | 同 requestId 二次提交 → 200 `{ok:true}` |
| retryStage | prepare failed → 修复执行体 → retry → needs-review，failure.attempts=2 |
| artifacts put/resolve | checksum 实算往返一致；不存在 → 404 |
| 未启动项目 | pipeline → 404 `WorkflowNotFoundError` |
| 业务状态 200 | FAILED/GATE_BLOCKED/NEEDS_REVIEW 的 pipeline 均 200；**真实 GateChain L2 拦截 → req=blocked 仍 200** |
| schema 400 / AT-5 422 / 状态守卫 409 | 缺 requestId→400；requestId 非 hex→422；对 pending 阶段决策→409 |
| 组合根装配 | 4 服务注入；MockToolExecutor 确定性；stageStatusToHttp 全业务状态 200 |

## 6. 发现的问题（组合根视角）

1. **阶段库默认 L2 规则为占位名，真实装配下会打回**（集成阶段需裁决）：
   `STAGE_LIBRARY` 中 req/test-case/dev 的 `defaultGates.l2.rules` 引用 `req-conflict-detect` /
   `test-case-granularity-commit` / `coverage-gate-block` / `dev-l2-rule`，而 orc-gate `l2.ts` 仅实现
   `required-artifact-types` / `based-on-key` / `checksum-present` / `drift-check` / `ac-mapping-coverage`。
   未知规则按"只严不松"判违规 → 默认模板下 req/dev/test-case 会被 L2 打回。**这是正确语义**（占位
   规则未实现 = 不可静默放行），B3 将其作为"真实 GateChain 产生 GATE_BLOCKED 且 HTTP 200"的验证点；
   集成阶段需实现规则或收敛占位名。
2. **`GET /api/v1/artifacts/:artifactId` 无法仅凭 artifactId 调 `ArtifactStore.resolve`**：
   resolve 需要含 `uri` 的 `ArtifactRef`，而接缝 `ArtifactStore` 只有 `head(artifactId)`（返回
   version/checksum，无 uri）。MVP 由应用层维护 `artifactId → 最新 ref` 索引（仅覆盖 POST 写入的产物）；
   引擎 `storeArtifacts` 只记引用不写内容（内容落库留集成阶段由边车完成），届时产物浏览服务需补全
   索引/查询面。已在 seams 层面记录（`ArtifactResolveResult` 无 uri 回查能力）。
3. **人工节点默认全开**：阶段库 prepare/req/arch/test-prep/test-case 的 `defaultHumanGate.enabled=true`，
   默认模板 start 后这些阶段 SUCCESS 即挂 needs-review（不会"全 done"）。这是符合契约#4 的领域行为，
   组合根原样接线；若需要全自动演示模板，需提供显式 `humanGate:{enabled:false}` 的项目模板。
4. **requestId 双防线**：schema 只做 presence（`minLength:1`），格式（32-hex）由 `assertRequestId`
   运行时断言 → 缺失 400 / 非法 422，符合 FR-01（写命令 requestId 为内容哈希、不含 timestamp）。

## 7. 遗留 TODO（集成阶段）

- [ ] **真实边车 HTTP 客户端（P6）**：`MockToolExecutor` → `SidecarHttpClient`（`POST /v1/stages/run` +
  `GET /v1/health` 含 modelTemplate 断言）；组合根注入点已就绪（`assemble({toolExecutor})`）。
- [ ] **真实 Temporal worker 接线**：`FlowEngineImpl` 内存 workflow 注册表 → Temporal（start=
  REJECT_DUPLICATE、submitDecision=Update、retryStage=Signal、applyPause 经状态守卫）；组合根保持
  `FlowEngine` 接口不变，替换 `flowEngine` 即可。
- [ ] **产物浏览完整查询面**：应用层 artifactId 索引 → 产物库/DB 索引（含引擎落库产物的 resolve）。
- [ ] **阶段库 L2 占位规则实现或收敛**（见 §6.1）。
- [ ] 生产 logger（`buildApp({logger:true})` 已支持）、鉴权/审计链（写命令入链）、CORS。

## 8. 验证命令（全绿）

```
pnpm --dir packages/api test    # 2 files / 29 tests passed
pnpm --dir packages/api lint    # 0 errors
pnpm --dir packages/api build   # tsc pass
pnpm build                      # turbo 10/10
pnpm lint                       # turbo 10/10
pnpm test                       # turbo 20/20
pnpm arch:check                 # 6/6 PASS（AT-1~AT-6）
```

## 9. I3-1 补充：真实边车 HTTP 客户端（`SidecarHttpClient`）

> 作者：I3-1 subagent（TS 侧 ToolExecutor 实现，接 P6 Python 边车）｜目标：`MockToolExecutor` → 真实 HTTP 执行体。

### 9.1 交付内容

| 文件 | 变更 | 职责 |
|------|------|------|
| `src/sidecar-client.ts` | **新增** | `SidecarHttpClient implements ToolExecutor`（executeStage / health）+ `SidecarHttpError` + `SidecarProtocolError` + `SidecarClientOptions` |
| `src/compose.ts` | 修改 | `AssembleOptions` 新增 `sidecarBaseUrl?: string`；`assemble()` 中 `options.toolExecutor ?? (options.sidecarBaseUrl ? new SidecarHttpClient(options.sidecarBaseUrl) : new MockToolExecutor())`，其余装配逻辑零改动 |
| `src/index.ts` | 修改 | 导出 `SidecarHttpClient` / `SidecarHttpError` / `SidecarProtocolError` / `type SidecarClientOptions` |
| `tests/sidecar-client.test.ts` | **新增** | 18 用例（注入 `fetchImpl` mock，不起真实边车） |

### 9.2 契约对齐（与 `packages/sidecar/app/main.py`，只读不改）

| 边车端点 | 客户端行为 | 对齐点 |
|----------|-----------|--------|
| `POST /v1/stages/run` | body = `JSON.stringify({context: ctx, config: cfg})`，`content-type: application/json` | 请求体 = `StageRunRequest{context, config}` |
| 响应 = StageResult + `conversationId` | **只挑选契约五字段**（status/artifacts/gateReport/failure/metrics）返回全新对象，`conversationId` 剥离——StageResult schema `additionalProperties: false`，直接透传会破坏契约 | 响应 = `StageRunResponse(StageResult 超集)` |
| `GET /v1/health` | 返回 `{ok, modelTemplate?, version?}` | `modelTemplate: null`（Python 侧 `DLC_MODEL_TEMPLATE` 未设置）归一为 `undefined`，符合 `ToolHealth` 可选字段 |
| 业务状态四值（AT-6） | 一律按 200 响应体解析，不做 HTTP 层状态映射 | SUCCESS/FAILED/GATE_BLOCKED/NEEDS_REVIEW 均为业务状态 |

- **L1 契约防线**：挑选出的五字段对象再走 `@dlc/contracts` 的 `validateStageResult`（ajv）校验，不过抛 `SidecarProtocolError`（含 issue 明细）——响应漂移在客户端即被拦截，不流入编排层。
- **接缝签名零改动**：`ToolExecutor`（contracts-internal，冻结）一字未动；`SidecarHttpClient implements ToolExecutor` 由 TS 结构检查保证一致。
- **可注入性**：`fetchImpl`（单测 mock）/ `timeoutMs`（AbortController，默认 30000ms，timer `unref` 不阻塞退出）；baseUrl 缺省读 `env DLC_SIDECAR_BASE`，再缺省 `http://localhost:8000`，尾部斜杠归一。

### 9.3 错误语义

| 场景 | 行为 | 说明 |
|------|------|------|
| 非 2xx | 抛 `SidecarHttpError`（`status` + body 摘要，截断 500 字符，空体 → `(empty body)`） | 不吞；调用方（编排层/集成）可据此区分协议失败与业务失败 |
| 网络错误（fetch 拒绝） | 原样上抛（TypeError 等） | 不吞、不包装 |
| 超时 | AbortController abort → fetch 拒绝 `AbortError`，原样上抛 | `timeoutMs` 默认 30000 |
| 2xx 非 JSON / 非法 status / L1 校验不过 | 抛 `SidecarProtocolError`（含 issues） | 契约防线，防响应漂移静默流入 |

### 9.4 测试（api 包 31 → 49 用例全绿）

`tests/sidecar-client.test.ts` 18 用例：请求体格式（url/method/headers/body 含 context+config）、响应解析（五字段 + 忽略 conversationId）、可选字段 null 归一、health 解析（含 `ok:false` 透传）、非 2xx → `SidecarHttpError`（status+body 摘要、空体占位）、网络错误上抛、超时（AbortError）、2xx 非法响应 → `SidecarProtocolError`、baseUrl 缺省/env/斜杠归一、`assemble({sidecarBaseUrl})` 切换 + 显式 `toolExecutor` 优先级。

验证命令（全绿）：`pnpm --dir packages/api test` → 4 files / **49 tests passed**；`lint` 0 errors；`build` tsc pass；根 `pnpm build` 10/10、`pnpm lint` 10/10、`pnpm test` 20/20、`pnpm arch:check` 6/6 PASS。

### 9.5 遗留 TODO（集成阶段）

- [ ] **真实边车联调验证**：起 Python 边车（`packages/sidecar`，uvicorn `:8000`）→ `assemble({sidecarBaseUrl})` 或 `DLC_SIDECAR_BASE` 环境变量 → 走一遍 start→executeStage→health 的真实链路；用 `DLC_MOCK_RESULT_STATUS` 覆盖四值业务状态验证 AT-6 仍 200。
- [ ] **conversationId 消费**：当前客户端按契约剥离会话锚点；集成阶段可考虑在调用侧透出 `conversationId`（如附到 TraceEvent/观测 span）供幂等重放与 OpenHands 会话续跑复用（边车 `generate_conversation_id` 已确定性推导）。
- [ ] **超时策略调优**：`timeoutMs` 目前全局单一值；真实模型执行耗时可超过 30s，集成阶段可按阶段/模型调整或改为流式/轮询。
- [ ] 组合根默认仍为 `MockToolExecutor`（缺省不建 SidecarHttpClient），避免无边车环境下 `assemble()` 隐式联网；真实装配入口（server bootstrap）显式传 `sidecarBaseUrl`。
