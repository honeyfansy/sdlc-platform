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
