# sdlc-platform 部署架构优化设计报告

> 版本：v1 ｜ 性质：**只读分析 + 设计报告（不产生任何代码/schema 变更）**
> 范围：`sdlc-platform` monorepo（web → api → sidecar/worker + Postgres/Temporal/Agent Server/LLM 网关）
> 依据：读代码结论（文中全部标注 `文件:行号`），不臆造。目标读者：运维架构师 / 后端负责人。

---

## 0. 结论摘要（TL;DR）

1. **当前架构在「单实例 MVP」口径下成立，但**绝大多数组件**不可直接水平扩展**：api 进程内持有
   内存 workflow registry + 4 个未切换的 InMemory 仓储 + 产物内容内存存储；sidecar 依赖本地
   workspace 文件系统与本地 SSH key；单 Postgres / 单 Temporal / 单 Agent Server / 单 LLM 网关。
2. **横向扩展的「总开关」是 Temporal 模式**：代码已具备（`DLC_TEMPORAL_ADDRESS`+`DLC_TEMPORAL_TASK_QUEUE`
   即切 `TemporalFlowEngine`，`compose.ts:370-381`），把 api 的无状态执行语义交给 Temporal 后，
   api 才真正可多副本。内存模式（`FlowEngineImpl`）下 api 只能单实例。
3. **并发问题清单共 11 项**，最严重 4 项：
   - 内存 workflow registry（`orc-flow/src/flow-engine.ts:245`）—— 多实例状态分裂 + 进程内
     长阻塞（`start` 在请求线程里同步跑完整个阶段链，`flow-engine.ts:874`）；
   - 产物内容仍存内存（`compose.ts:260-262`：metadata 落 PG、**content 仍 InMemoryStorage**），
     且 api 层 `artifactRegistry` 是每实例 Map（`app.ts:109`）—— 多实例 GET 404；
   - worker 默认依赖内存 ArtifactStore / MemoryJsonlSink（`worker.ts:57-67`）—— 多 worker 门禁不一致；
   - sidecar workspace 按 conversation 落本地磁盘、无共享存储、无并发写保护 —— 重试并发写同一目录
     会 git index 竞争 / 文件互踩；水平扩展后产物仍只在单机磁盘。
4. **弹性伸缩最优指标 = 「AI 执行并发度（in-flight stage executions）」**：它直接度量系统瓶颈
   （LLM 调用链），比 QPS/CPU 更能反映「需求增多 → 编排增多 → AI 执行排队」的因果链。
   各组件再配 2 个辅助指标（详见 §5）。
5. **限流必须三层**：网关层（全局 QPS/并发）→ 应用层（Fastify 路由级 per-user 桶，429+退避）→
   AI 调用层（sidecar 并发信号量 + LLM 令牌桶 + 指数退避 + 熔断）。现有代码**完全没有限流**，
   依赖上游 LLM 网关与 OpenHands 自身限流，属系统性缺口。
6. **实施顺序**：先「去内存化 + 切 Temporal 模式」（1 个组合根配置项 + 仓储切换，改动小、收益大）
   → 再「无状态化 + 多副本 + 共享存储」→ 再「弹性伸缩」→ 最后「限流与稳定性」。

---

## 1. 现状梳理（读代码确认的事实基线）

### 1.1 组件与端口（对照 `deploy/docker-compose.mvp.yml`、`deploy/.env.example`、`部署-测试环境-docker-compose.md`）

| 组件 | 端口 | 代码位置 | 当前部署形态 |
|---|---|---|---|
| web（Umi Max SPA） | 8001（dev）/ 80（nginx） | `apps/web`（`.umirc.ts` proxy `/api`→`http://localhost:3000`） | 静态资源，nginx 托管 |
| api（Fastify 控制面） | 3000 | `packages/api`（`server.ts` / `compose.ts` / `app.ts`） | 1 实例 |
| sidecar（Python FastAPI） | 8000 | `packages/sidecar`（`app/main.py` / `openhands_executor.py`） | 1 实例 |
| worker（Temporal worker） | 无 HTTP | `packages/worker`（`server.ts` / `workflows.ts` / `activities.ts`） | 1 实例 |
| Postgres | 5432 | 4 库：`temporal`/`temporal_visibility`/`langfuse`/`dlc`（`deploy/init/01-create-databases.sh`） | 1 实例 |
| Temporal | 7233 | `temporalio/auto-setup`（`docker-compose.mvp.yml:35-58`） | 1 实例 |
| Agent Server（OpenHands） | 8080 | `ghcr.io/openhands/agent-canvas:latest`（`docker-compose.mvp.yml:62-73`） | 1 实例 |
| LLM 网关（DeepSeek，OpenAI 兼容） | 8787 | 外部组件；`DLC_LLM_BASE_URL`/`DLC_LLM_MODEL`（`.env.example:50-54`；`l3-http.ts:52-55`） | 1 实例（外部） |

### 1.2 api 组合根两种装配模式（`packages/api/src/compose.ts`）

- **内存模式（缺省）**：`FlowEngineImpl`（`orc-flow`，进程内 `workflows: Map`）+ 全部 InMemory 仓储。
- **Temporal 模式**（`options.temporal` 非空，`compose.ts:370-381`）：`TemporalFlowEngine`（`worker/temporal-flow-engine.ts`），
  `start` 变「起 workflow 即返回」，`submitDecision/retryStage/transitionStage` 变 Signal（异步），
  只读变 Query。**这是已实现但未在 compose 里默认启用的横向扩展底座**（`server.ts:39-47` 有 env 开关）。
- **Postgres 接线**（`options.databaseUrl` 非空，`compose.ts:244-251`）：org/template/audit/pipelineState
  切 Postgres；**但 quality-archive / prompt-library / knowledge-base / validation-history / 产物内容仍是内存实现**：

| 数据域 | 内存实现（当前接线） | Postgres 实现（已存在未接线） | 备注 |
|---|---|---|---|
| org/需求/审批/文档 | `createInMemoryOrgRepository`（无 pool 时） | `PostgresOrgRepository`（`org/src/postgres-org-repository.ts`） | ✅ 有 pool 即切 |
| 流程模板 | `InMemoryTemplateRepository` | `PostgresTemplateRepository`（`orc-config`） | ✅ 已切 |
| 产物元数据 | `InMemoryArtifactMetadataStore` | `PostgresArtifactMetadataStore`（`orc-artifact`） | ✅ 已切 |
| **产物内容** | **`InMemoryStorage`（`compose.ts:260-262`，即使有 pool 也内存）** | 无（S3/MinIO 待接线） | ⚠️ **内容仍进程内存** |
| 审计 | `InMemoryAuditRepository` | `PostgresAuditRepository` | ✅ 已切 |
| pipeline 快照 | `InMemoryPipelineStateStore` | `PostgresPipelineStateStore` | ✅ 已切 |
| 质量档案 | `InMemoryQualityArchive`（`compose.ts:275`） | `PostgresQualityArchive`（`quality-archive`） | ⚠️ 未切换 |
| prompt 模板库 | `InMemoryPromptLibrary`（`compose.ts:277`） | `PostgresPromptLibrary`（`prompt-library`） | ⚠️ 未切换 |
| 知识库 | `InMemoryKnowledgeLibrary`（`compose.ts:279`） | `PostgresKnowledgeLibrary`（`knowledge-base`） | ⚠️ 未切换 |
| 校验历史 | `InMemoryValidationHistory`（`compose.ts:334`） | **无 Postgres 版本**（`orc-flow/src/validation-history.ts:57`） | ⚠️ 需新实现 |
| 阶段 hook | `InMemoryHookRuntime`（`api/src/hook-runtime.ts:44`） | 无 | 门禁逻辑无状态，可保留 |

### 1.3 执行链与阻塞模型

- **内存模式**：`POST /start` → `FlowEngineImpl.start` → `advance`（`flow-engine.ts:714-735`，**串行**跑就绪阶段）
  → `runStage` → `toolExecutor.executeStage`（`flow-engine.ts:874`，同步 await 边车 HTTP，最长
  `DLC_SIDECAR_TIMEOUT_MS` 默认 **10 分钟**，`tool-client/src/sidecar-client.ts:72`）。
  → **一个 start 请求会占用请求处理链路长达数分钟**，且 DAG 并行机会未利用。
- **Temporal 模式**：`start` 只 `client.workflow.start` 立即返回；阶段执行在 worker 的 Activity 里
  （`activities.ts` → `SidecarHttpClient`，10 分钟 startToClose 超时），workflow 状态存 Temporal history（durable）。
- **sidecar**：FastAPI 端点全部是同步 `def`（`main.py:120`），运行在线程池（uvicorn 默认 40 线程）；
  每次 `run_stage` 阻塞一个线程最长 `_MAX_WAIT_S=600s`（`openhands_executor.py:130,437-455`）。
- **worker**：`activities.ts:41-54` 模块级全局 `deps`，每进程注入一次；Activity 内**无真实 Temporal
  heartbeat**（`activities.ts:76-86` 注释明示 MVP 用事件代替），长任务靠 startToClose 超时兜底。

### 1.4 观测

- `ObservabilityImpl`（`observability/src/impl.ts:67-97`）：**进程内 buffer** + 默认 `FileJsonlSink`
  写本地 `events/` 目录（`jsonl-sink.ts:69`）；OTLP exporter 可选（`DLC_OTLP_ENDPOINT`）。多实例时
  事件分散在各实例本地磁盘；metrics 聚合（`metrics.ts`）只聚合**本进程** buffer + 本地文件。

---

## 2. 横向扩展能力评估表

> 结论列：✅ = 可直接多副本；⚠️ = 有条件（先完成前置改造）；❌ = 当前不能（有状态且无共享存储）。

| 组件 | 无状态/有状态 | 瓶颈点 | 可否水平扩 | 前置条件 |
|---|---|---|---|---|
| **web（前端）** | 无状态（静态 SPA） | 无（nginx 反代） | ✅ | `DLC_API_BASE` 构建期注入：要么统一走 nginx 同源 `/api` 反代（`apps/web/.umirc.ts` proxy 已支持），要么每环境重建 |
| **api（Temporal 模式）** | **无状态**（执行态在 Temporal，读模型/审计/org 在 PG） | Temporal gRPC 连接数、PG 连接池 | ✅ | ① 切 `TemporalFlowEngine`（env 已支持）；② 4 个 InMemory 仓储切 PG；③ 产物内容接对象存储 |
| **api（内存模式 FlowEngineImpl）** | **有状态**（`flow-engine.ts:245` workflows Map 进程内） | 单实例内存 registry + 请求长阻塞 | ❌ | 必须切 Temporal 模式；或加「实例亲和 + 单写者」约束（仅限低并发，不建议） |
| **worker（Temporal worker）** | 无状态（同 task queue 多 worker 轮询） | ① Activity 并发受进程内依赖；② `defaultActivityDeps` 内存 ArtifactStore/MemoryJsonlSink（`worker.ts:57-67`） | ⚠️ | ① 依赖改共享：ArtifactStore 内容接对象存储、观测接 OTLP；② Activity 补真实 heartbeat 防误超时；③ 同 taskQueue 多副本即可（Temporal 天然分发） |
| **sidecar** | **半有状态**（HTTP 无状态，但 workspace/SSH key 在本地磁盘） | ① 本地 workspace 文件系统；② 本地 SSH key 目录；③ 线程池（40 并发上限）；④ 无限流 | ⚠️ | ① workspace 改共享存储（NFS/EFS/挂载卷）或按 conversation_id 一致性哈希路由（会话亲和）；② SSH key 目录以共享卷/Secret 挂载；③ 多副本 + 会话亲和；④ 加并发信号量 |
| **Postgres** | 有状态 | ① 单实例（4 库共挤一个）；② 每 api 实例独立 `pg.Pool`（默认 max=10）；③ 启动时多实例并发 `ensure*Schema` DDL | ❌（单写） | ① 加 PgBouncer 连接池；② 读多写少（看板/度量/校验历史）上只读副本；③ DDL 迁移独立成 Job（幂等 `IF NOT EXISTS` 仍会锁竞争） |
| **Temporal** | 有状态（状态在 PG） | 单 server 容器；`numHistoryShards` 首启定死（部署文档 §8.2 已标注 FR-10） | ⚠️ | 生产拆分 frontend/history/matching 多进程（官方多容器部署）；shard 数扩容前规划好 |
| **Agent Server（OpenHands）** | 半有状态（沙箱 + 进行中 conversation 在内存/容器内） | 单实例，所有 conversation 挤一个容器；workspace 单挂载 | ⚠️ | 多副本 + 会话亲和路由（sidecar 按 conversation_id 哈希选实例）；workspace 共享存储 |
| **LLM 网关（8787）** | 无状态（外部） | 上游 RPM/TPM 配额、429 行为 | ⚠️ | 由网关厂商/DeepSeek 侧限流；我方需客户端退避 + 并发限制，**不能无脑扩 sidecar 否则打爆上游** |
| **观测（events/ 本地 JSONL）** | 无状态 | 每实例本地文件 → 数据碎片化 | ⚠️ | 接 Langfuse OTLP（`DLC_OTLP_ENDPOINT` 已支持），本地 JSONL 仅留作兜底 |

**一句话结论**：web/api(Temporal)/worker 是「天然可扩」三件套；sidecar/Agent Server 是「可扩但先解决
共享存储与会话亲和」；Postgres/Temporal/LLM 网关是「有状态瓶颈，扩不动就限流 + 优化连接」。

---

## 3. 目标架构设计（横向扩展后的拓扑）

```
                          ┌───────────────────────────────┐
                          │   LB / API Gateway (nginx)     │   ← 全局限流 + TLS + /api 反代
                          └───────┬───────────────┬────────┘
              HTTP                │               │
     ┌──────────────────┐         │               │
     │  web (CDN/nginx) │── 静态 ─┘               │
     └──────────────────┘                        │
                          ┌──────────────────────▼─────────────────────┐
                          │   api ×N（无状态，Temporal 模式）            │
                          │  · TemporalFlowEngine（start/Signal/Query）  │
                          │  · 全部仓储切 Postgres（含质量档案/prompt/    │
                          │    知识库/校验历史）                          │
                          │  · 产物内容 → MinIO/S3（Claim Check）         │
                          └───────┬───────────────────┬────────────────┘
                  Temporal gRPC  │                   │ PostgreSQL
                          ┌──────▼──────┐     ┌──────▼───────────────┐
                          │ Temporal    │     │  PgBouncer（连接池）  │
                          │ ×M (server) │     └──────┬───────────────┘
                          └──────┬──────┘            │
                                 │             ┌─────▼─────────────┐
                    ┌────────────▼─────────┐   │  Postgres          │
                    │  worker ×K           │   │  · primary（写）    │
                    │  · 共享 ArtifactStore│   │  · replica ×R（读） │
                    │  · OTLP 观测          │   └────────────────────┘
                    └────────────┬─────────┘
                          HTTP   │（会话亲和：conversation_id 一致性哈希）
                    ┌────────────▼───────────────────────────────┐
                    │  sidecar ×P  ── HTTP ──▶  agent-server ×Q   │
                    │  · 共享 workspace（NFS/EFS）或会话亲和       │
                    │  · SSH key 共享卷挂载（按 teamId）           │
                    │  · 并发信号量 + LLM 令牌桶 + 指数退避        │
                    └────────────┬────────────────────────────────┘
                          ┌──────▼───────────────┐
                          │  LLM 网关（外部 8787） │ ← 上游限流 + 我方退避
                          └──────────────────────┘
```

### 3.1 关键设计点

1. **api 无状态化（第 1 优先）**：组合根已支持 Temporal 模式，生产 `server.ts` 注入
   `DLC_TEMPORAL_ADDRESS` + `DLC_TEMPORAL_TASK_QUEUE` 即切。多副本 api 共享同一 Temporal + 同一 PG，
   `REJECT_DUPLICATE`（`worker/src/client.ts` startPipeline）保证同一 project 只跑一个 workflow。
2. **产物 Claim Check 落对象存储**：`ArtifactStoreImpl` 目前 content 是 `InMemoryStorage`
   （`compose.ts:260-262`）—— 补 S3/MinIO `StorageBackend`（代码结构已留接口
   `orc-artifact/src/storage.ts:51`），元数据已落 PG；`app.ts:109` 的每实例 `artifactRegistry` 改为
   从 ArtifactStore/元数据查询（或删掉，直接用 metadata store）。
3. **worker 多副本**：同一 taskQueue 多 worker 由 Temporal 分发；`defaultActivityDeps`
   （`worker.ts:57-67`）改为共享 ArtifactStore（对象存储）+ OTLP 观测，保证任意 worker 处理同一
   workflow 的后续 activity 时门禁/观测上下文一致；Activity 补真实 heartbeat。
4. **sidecar 会话亲和**：`conversation_id = uuid5(projectId, stageId, goalRef)`（`sidecar/app/conversation.py:16-21`）
   确定性 —— 天然可作为一致性哈希键：sidecar 注册表（Redis/一致性哈希）把同一 conversation 固定
   路由到同一 sidecar 实例，避免并发重试互踩 workspace；或更简单：workspace 挂共享卷（NFS/EFS）。
5. **Postgres 连接池 + 读写分离**：所有自研仓储注入同一个 PgBouncer 地址（`compose.ts:245` 只改
   `connectionString`）；只读聚合（`metrics-routes.ts` 看板、`validation-history-routes.ts`、审计查询）
   走只读副本连接串。**DDL 迁移从 `assemble()` 启动逻辑拆出**（`compose.ts:246-250` 的 5 个
   `ensure*Schema`），改由独立迁移 Job 执行。
6. **观测集中化**：`ObservabilityImpl` 默认接 OTLP（`impl.ts:87-93` 已支持 `DLC_OTLP_ENDPOINT`），
   多实例事件汇聚 Langfuse；`events/` 本地 JSONL 仅作缓冲兜底。

---

## 4. 并发问题清单（位置 / 问题 / 影响 / 修复）

| # | 位置（代码） | 问题 | 影响 | 修复方案 |
|---|---|---|---|---|
| C1 | `orc-flow/src/flow-engine.ts:245` 内存 workflow registry（`workflows: Map<workflowId, WorkflowRuntime>`） | 执行态只存在进程内；多 api 实例各持一份 | 实例 A 启动的项目，请求打到实例 B → `WorkflowNotFoundError` 404 / `alreadyRunning` 判定不一致；进程重启全部丢失 | 切 Temporal 模式（`TemporalFlowEngine`，执行态进 Temporal history）；内存模式仅限单实例开发用，加启动告警 |
| C2 | `orc-flow/src/flow-engine.ts:714-735,874` `start` 请求内同步跑完阶段链（`advance` 串行 + `toolExecutor.executeStage` 阻塞，最长 10 分钟） | 请求线程长阻塞；DAG 并行机会浪费；并发 start 打满 Fastify 连接 | 高并发下 API 无响应、连接耗尽、超时误判失败 | Temporal 模式：`start` 只启 workflow 立即返回，阶段执行移到 worker Activity；内存模式可先给 `start` 加「异步执行 + 轮询」包装（改动较大，不建议） |
| C3 | `api/src/app.ts:109` 每实例 `artifactRegistry: Map<artifactId, ArtifactRef>` | 产物索引进程内；PUT 到 A 实例 GET 到 B 实例 404 | 多实例下产物读取不一致；重启丢失 | 删除该 Map，`GET /artifacts/:id` 直接走 `ArtifactStore.resolve`（metadata 已落 PG）；或按 artifactId 做实例亲和 |
| C4 | `api/src/compose.ts:260-262` 产物**内容**仍是 `InMemoryStorage`（即使有 pool） | 内容进程内存，无共享、无持久化；大文件撑爆内存 | 多实例读取不一致 + 重启丢内容 + 内存无限增长 | 实现 S3/MinIO `StorageBackend`（接口已存在 `orc-artifact/src/storage.ts:51`），compose 注入对象存储 |
| C5 | `api/src/compose.ts:275-279,334` 4 个 InMemory 仓储未切 PG（quality-archive / prompt-library / knowledge-base / validation-history） | 每实例独立副本、数据不一致、重启丢失 | 质量档案/知识库/prompt/校验历史在多实例间不可见；看板数据碎片化 | 切换 `PostgresQualityArchive` / `PostgresPromptLibrary` / `PostgresKnowledgeLibrary`（均已实现，见 §1.2 表）；validation-history 需**新实现** Postgres 版（目前仅 InMemory，`orc-flow/src/validation-history.ts:57`） |
| C6 | `api/src/dingtalk.ts:34` 模块级 `states: Map`（OAuth state 防 CSRF） | 进程内状态；回调可能打到另一实例 | 多实例下钉钉 OAuth 回调 state 校验失败（BadState） | state 落 Redis（TTL 5min）或内存态 + 实例亲和；短期可接受（登录低频），但多实例必须处理 |
| C7 | `worker/src/worker.ts:57-67` + `activities.ts:41-54` 默认依赖 `InMemoryStorage` + `MemoryJsonlSink`，模块级全局注入 | 每个 worker 进程独立内存；同一 workflow 的后续 activity 可能被另一 worker 执行 | 门禁（GateChain）读不到先前 activity 存的产物 → 门禁判定不一致；观测事件分散丢失 | 依赖改共享：ArtifactStore 内容接对象存储、observability 接 OTLP；`setActivityDeps` 改为启动时从环境装配（保持注入模式，只换实现） |
| C8 | `worker/src/activities.ts:76-86` 无真实 Temporal heartbeat（MVP 用观测事件代替） | 长 Activity（>10min startToClose）可能被误判超时重试；重试与在跑任务并发 | 阶段重复执行、产物重复提交（git commit 幂等性靠旁路，但 OpenHands conversation 可能双跑） | Activity 内 `activityContext.heartbeat()` 周期上报 + 适度调大 startToClose（如 20-30min）+ `retryPolicy` 指数退避 |
| C9 | `sidecar/app/openhands_executor.py:548-563` workspace 按 `workspace_base/conversation_id` 落**本地磁盘**；`git_workspace.py:278-324` 幂等 clone + `commit_workspace`（`git add -A && commit`） | ① 同一 conversation 并发（retryStage 与在跑 run）写同一目录 → git index.lock 竞争 / 文件互踩 / 双 commit；② 水平扩展后产物只在单机磁盘；③ workspace 无限累积 | 产物丢失/错乱、git 提交竞争失败（旁路仅记日志 → 静默丢提交）、磁盘膨胀 | ① 会话亲和路由（按 conversation_id 哈希固定 sidecar）或共享卷；② 产物收集后即传对象存储（Claim Check），workspace 只做工作区；③ 加 workspace 清理 Job（按 TTL/项目完成态） |
| C10 | `sidecar/app/git_workspace.py:179-201` SSH key 按 `{DLC_SSH_KEY_DIR}/{teamId}/id_rsa` 读**本地路径** | 水平扩展时每实例需同一 key 目录；key 轮换需全量同步；同一 team 共享一把 key 无并发控制 | 新 sidecar 实例无 key → clone 全部 FAILED（诚实失败但大面积）；key 泄露面随实例数扩大 | SSH key 目录改**共享卷 / k8s Secret 挂载**；轮换流程（先挂新 key 再摘旧 key）；可加每 team 并发克隆信号量 |
| C11 | `api/src/compose.ts:244-251` 每实例 `new Pool()`（默认 max=10）+ 启动时 5 个 `ensure*Schema` 并发 DDL | ① 连接数 = 实例数 × 10，无共享池；② 多实例并发建表 DDL 锁竞争 | PG 连接耗尽（max_connections 默认 100）；启动抖动 | ① PgBouncer 事务级池（连接串指过去即可，仓储依赖倒置不变）；② DDL 迁移独立 Job，实例启动只探活不建表 |
| C12 | `api/src/app.ts` + `compose.ts` 无任何限流（Fastify 无 rate-limit 插件；sidecar 无并发控制） | 突发流量/突发 start → LLM 网关 429 → 阶段 FAILED(retryable) → 重试风暴 | 上游限流触发、体验劣化、资源空转 | 三层限流（§6） |

> 附：`plugin-runtime`（seams 各 provider）与 `orc-gate`/`orc-human` 的 registry 均为进程内 Map
> （`plugin-runtime/src/seams/*/provider.ts`、`orc-human/src/registry.ts:39`），属于「单进程内并发安全、
> 跨实例不共享」的同类问题；若未来按进程插件化部署，需同样外置。

---

## 5. 弹性伸缩指标设计

### 5.1 指标选型总原则

- **首选「AI 执行并发度」（in-flight stage executions / sidecar 进行中任务数）**：
  这是系统真正的资源瓶颈——每个 stage = 一次 OpenHands conversation = 一串 LLM 调用。
  需求增多 → 编排增多 → AI 执行排队，这个指标直接度量排队，**比 QPS 更早、更准**地反映容量压力。
- **辅助指标**：各组件配 2 个（容量类 + 质量类），避免单指标抖动误扩缩。
- **扩缩原则**：优先横向扩**无状态**（api/worker/sidecar/web），不扩有状态（PG/Temporal 靠资源升级或分片）。

### 5.2 各组件指标与策略

| 组件 | 首选指标 | 阈值 | 扩/缩策略 | 为什么选它 |
|---|---|---|---|---|
| **api** | ① QPS（网关统计）② p99 延迟 | 扩：QPS 持续 5min > 80% 实例承载能力（压测标定，如 500rps/实例）；缩：< 30%；p99 > 500ms 且 CPU 低 → 查慢查询而非扩容 | HPA：min 2 / max 10，按 QPS；**必须 Temporal 模式**，否则扩了也白扩（C1） | api 是纯请求面，QPS 直接对应在线并发；延迟兜底防「扩了但慢在 DB」 |
| **worker** | ① task queue 积压（Temporal 指标：workflow/activity task backlog）② 活跃 workflow 数 | 扩：backlog 持续 5min > 0 且增长；缩：backlog = 0 持续 10min | HPA：min 2 / max 20，按 backlog；Temporal 官方指标 `temporal_worker_task_queue_backlog` | worker 是消费端，积压 = 消费者不足，最直接 |
| **sidecar** | ① **in-flight stage executions**（并发执行数）② 线程池排队深度 ③ CPU | 扩：in-flight 接近并发上限（如 32/40）持续 3min；缩：< 30% 持续 10min | HPA：min 1 / max 8，按 in-flight；**配合会话亲和**（C9） | 直接度量 AI 执行瓶颈；线程池排队先于 CPU 饱和 |
| **Agent Server** | ① 活跃 conversation 数 ② 内存 | 扩：活跃 conversation > 阈值（压测标定，如 10/实例）持续 3min | 与 sidecar 1:N 联动扩缩（sidecar 会话亲和 → agent-server 路由）；多副本 | OpenHands 沙箱是有状态资源，conversation 数 = 承载量 |
| **Postgres** | ① 连接数（PgBouncer 池占用）② 慢查询数 ③ CPU | 连接 > 80% 池上限 → 告警 + 扩池/加 replica；慢查询 > 阈值 → 索引/读副本分流 | 只读副本扩缩（看板/度量读走 replica）；**主库不自动扩缩**（单写） | 读多写少：写路径固定，读路径弹性 |
| **Temporal** | ① history shard 负载 ② 持久化延迟 | 官方监控看板；shard 不均 → 扩容 server 进程 | 多 server 进程（frontend/history/matching 分离） | 有状态，扩进程不扩数据 |
| **LLM 网关** | ① RPM/TPM ② 429 率 | 429 率 > 5% → 我方降并发而非扩 sidecar | 客户端退避 + 熔断（§6.3）；与供应商协调配额 | 外部配额硬约束，只能适配 |
| **web** | 静态流量 QPS | 无状态，CDN 缓存为主 | CDN / nginx 多副本 | 纯静态 |

---

## 6. API 限流方案（三层）

### 6.1 网关层（nginx / API Gateway）—— 全局兜底

- **QPS 限流**：每客户端 IP + 每用户 token 双维度，`limit_req`（或云 WAF/网关），如全局 2000rps、
  单 IP 50rps、burst 100。
- **并发连接限流**：`limit_conn` 防慢请求占满连接（内存模式 `start` 长阻塞尤其需要）。
- **429 语义**：统一返回 `429` + `Retry-After` 头；前端（`apps/web/src/utils/request.ts`）做 429 退避提示。

### 6.2 应用层（Fastify）—— 业务语义限流

- 引入 `@fastify/rate-limit`（**Redis 存储**，多实例共享计数，否则每实例各自为政）。
- 按路由分级：
  - **读路由**（pipeline/running/stage-configs/看板/度量）：宽松，如 200rpm/用户；
  - **写命令**（start/decisions/retry/transition）：严格，如 30rpm/用户 —— 写命令是编排入口，
    一次 start 触发整条 AI 执行链，必须最严；
  - **慢/重路由**（artifacts PUT、知识库导入）：按体量限制。
- **幂等兜底已具备**：AT-5 `requestId`（`app.ts:150` `assertRequestId`），限流重试不会造成重复执行
  （内存模式 `processedRequests` Set / Temporal 模式靠 workflow 幂等），这是 429 后安全重试的前提。

### 6.3 AI 调用层（sidecar → Agent Server → LLM 网关）—— 防上游 429

- **并发信号量**：sidecar 进程内 `asyncio.Semaphore` / 线程池上限（默认 40 线程），限制同时进行中的
  OpenHands conversation 数（如 16），超出即返回可重试错误（或排队）。
- **LLM 令牌桶**：对 `DLC_LLM_MODEL` 对应模型做 RPM/TPM 令牌桶（进程内 + Redis 分布式），
  超限请求排队或快速失败。
- **指数退避重试**：`OpenHandsExecutor`（`openhands_executor.py:315-318`）目前对 HTTP 错误直接折叠为
  `FAILED(retryable=true)` —— 改为对 429/5xx 做指数退避重试（1s/2s/4s… 上限 3 次）再 FAILED；
  worker Activity 侧补 `retryPolicy` 指数退避（`activities.ts` 目前不自动重试，`workflows.ts` 注释明确）。
- **AI 调用排队**：Temporal 天然是排队层（workflow 挂起不占资源）；内存模式需在 api 加应用内队列
  （或直接切 Temporal 模式，推荐后者）。
- **熔断**：LLM 网关 429/5xx 连续 N 次 → 熔断 30s，期间 L3 门禁回退 MockEvaluator
  （`l3-http.ts:20-24` 已实现优雅降级），阶段执行快速失败而非打爆上游。
- **度量**：`sidecar_queue_depth`、`llm_429_rate`、`llm_retry_count` —— 接入 §5 指标体系。

---

## 7. 分阶段实施建议（含每步风险）

| 阶段 | 内容 | 改动量 | 风险与对策 |
|---|---|---|---|
| **Phase 0 — 基线与度量**（0.5 周） | ① api 暴露 Prometheus 指标（QPS/延迟/内存 workflow 数）；② worker 暴露 Temporal backlog 指标；③ sidecar 暴露 in-flight 指标；④ 压测标定各组件单实例容量 | 小（加 /metrics 端点，不动业务） | 低。风险：指标口径不统一 → 用 Prometheus 命名规范 + 文档固化 |
| **Phase 1 — 去内存化 + 切 Temporal 模式**（1-2 周） | ① 生产 compose 注入 `DLC_TEMPORAL_ADDRESS/TASK_QUEUE`（`server.ts:39-47` 已支持）；② compose 切换 3 个已实现的 PG 仓储（quality-archive/prompt/knowledge，`compose.ts:275-279`）+ 新实现 validation-history PG 版；③ 产物内容接 MinIO/S3 StorageBackend（`orc-artifact/src/storage.ts` 接口已留）；④ 删/改 `app.ts:109` artifactRegistry；⑤ DDL 迁移拆独立 Job（`compose.ts:246-250`） | 中（组合根 + 1 个新仓储 + 1 个 storage 实现） | **中**。风险①：内存→PG 切换数据迁移（历史数据无 → 空表开始，无迁移负担）；风险②：Temporal 模式 Signal 异步语义与内存模式同步语义差异（`submitDecision` 不再同步落态）→ 前端轮询兼容（`GET pipeline` 已是轮询模型）；风险③：worker 未接线时 workflow 卡住 → 先起 worker 再切（部署顺序控制） |
| **Phase 2 — 无状态化 + 多副本 + 共享存储**（1-2 周） | ① nginx LB + api ×N（Temporal 模式验证多实例一致性）；② worker ×K 同 taskQueue；③ worker 依赖改共享（对象存储 + OTLP）；④ sidecar/Agent Server 多副本 + 会话亲和（conversation_id 哈希）或共享 workspace 卷；⑤ SSH key 共享卷挂载；⑥ PgBouncer + 只读副本 | 中（部署层为主 + worker 依赖装配小改） | **高**。风险①：sidecar 多副本未做亲和时 workspace 互踩（C9）→ 亲和路由必须先于扩副本；风险②：多 api 实例 + 内存仓储残留（prompt 等）→ 数据不一致，故必须 Phase 1 先行；风险③：钉钉 OAuth state（C6）→ Redis 化；风险④：观测碎片化 → OTLP 先行 |
| **Phase 3 — 弹性伸缩**（1 周） | 按 §5 指标接 HPA（api QPS / worker backlog / sidecar in-flight）；扩容策略 + 冷却时间；缩容保护（AI 执行中实例不缩） | 小（k8s HPA + Prometheus Adapter） | 中。风险：单指标抖动 → 双指标 AND/OR 策略 + 冷却；缩容杀掉进行中 conversation → 缩容前先排空（Temporal 模式 worker 天然安全；sidecar 靠亲和 + 优雅关停） |
| **Phase 4 — 限流与稳定性**（1 周） | §6 三层限流落地：网关 limit_req / Fastify rate-limit(Redis) / sidecar 信号量 + LLM 令牌桶 + 指数退避 + 熔断；429 前端退避 | 中 | 中。风险：限流误伤正常用户 → 阈值按压测标定 + 分桶（用户/团队）；熔断误触发 → 半开状态 + 阈值调参 |

**依赖关系**：Phase 1 ⊃ Phase 2 ⊃ Phase 3（扩缩的前提是无状态）；Phase 4 可与 1-2 并行。
**每步验收**：Phase 1 验收「2 实例 api + 1 worker 下 start/decision/retry/pipeline 全链路一致」；
Phase 2 验收「kill 任意 api/sidecar 实例，进行中 workflow 不丢、产物可读」；
Phase 3 验收「压测触发自动扩缩，无 AI 执行中断」；Phase 4 验收「429 风暴下无重试雪崩、上游零投诉」。

---

## 附录 A. 关键代码索引（本次分析依据）

| 事实 | 位置 |
|---|---|
| 组合根装配 + InMemory 选择 | `packages/api/src/compose.ts:241-398` |
| Temporal 模式开关 | `packages/api/src/compose.ts:370-381`；`server.ts:30-47` |
| 每实例 artifactRegistry | `packages/api/src/app.ts:109` |
| 钉钉 OAuth state 内存态 | `packages/api/src/dingtalk.ts:34` |
| 内存 workflow registry | `packages/orc-flow/src/flow-engine.ts:245` |
| start 内同步串行跑阶段链 | `packages/orc-flow/src/flow-engine.ts:714-735, 874` |
| worker 默认内存依赖 | `packages/worker/src/worker.ts:57-67`；`activities.ts:41-54, 76-86` |
| sidecar 同步阻塞路由 | `packages/sidecar/app/main.py:120-131` |
| sidecar workspace 本地磁盘 | `packages/sidecar/app/openhands_executor.py:548-563`；轮询 `_MAX_WAIT_S=600`（:130,437-455） |
| SSH key 按团队本地路径 | `packages/sidecar/app/git_workspace.py:179-201` |
| 确定性 conversation_id | `packages/sidecar/app/conversation.py:16-21` |
| 观测进程内 buffer + 本地 JSONL | `packages/observability/src/impl.ts:67-97`；`jsonl-sink.ts:69` |
| L3 LLM 门禁优雅降级 | `packages/orc-gate/src/l3-http.ts:20-24, 52-55` |
| 前端 proxy /api | `apps/web/.umirc.ts` |
| 部署拓扑（单机 compose） | `deploy/docker-compose.mvp.yml`；`部署-测试环境-docker-compose.md`（§8 k8s 映射） |
