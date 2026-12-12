# sdlc-platform 弹性伸缩（Phase 3）— SCALING.md

> 版本：v1 ｜ 性质：部署层配置 + 指标契约说明（零契约变更：不改任何既有 API 契约）
> 依据：`docs/deployment-architecture.md` §5（弹性伸缩指标设计）/ §2（横向扩展能力评估）
> 落地：`docker-compose.mvp.yml`（单副本基线）+ `docker-compose.scale.yml`（compose 多副本参考）
> 　　　+ `deploy/k8s/hpa-example.yaml`（K8s HPA 示例）
> 采集端点：api `GET /api/v1/metrics/http`、sidecar `GET /v1/metrics/in-flight`
> 　　　　　（均**新增只读端点**，既有 `GET /api/v1/health`、`GET /v1/health` 响应体不变）

---

## 1. 总原则（deployment-architecture.md §5.1）

1. **首选指标 = AI 执行并发度（in-flight stage executions）**：每个 stage = 一次
   OpenHands conversation = 一串 LLM 调用，是系统真正的资源瓶颈。需求增多 → 编排增多 →
   AI 执行排队 —— in-flight 直接度量排队，**比 QPS 更早、更准**地反映容量压力。
2. **辅助指标**：各组件配 2 个（容量类 + 质量类），避免单指标抖动误扩缩。
3. **优先横向扩无状态**（web / api / worker / sidecar），**不扩有状态**（Postgres / Temporal
   靠资源升级或分片；LLM 网关是外部配额硬约束，只能适配）。
4. **api 多副本必须 Temporal 模式**（`DLC_TEMPORAL_ADDRESS` 注入）。内存模式
   （FlowEngineImpl）执行态在进程内（C1），多副本只会「扩了也白扩」甚至状态分裂。

| 组件 | 无状态/有状态 | 可否水平扩 | 前置条件 |
|---|---|---|---|
| api | 无状态（Temporal 模式） | ✅ | 切 Temporal 模式 + 仓储切 PG + 产物接对象存储（Phase 1） |
| worker | 无状态 | ✅ | 同 taskQueue 多副本即分发；依赖改共享（对象存储 + OTLP） |
| sidecar | 半有状态（workspace/SSH key 本地） | ⚠️ 有条件 | **当前**：共享 workspace 卷 + SSH key 共享卷 + 会话亲和；**目标**（ADR-011）：workspace 按 runId 隔离，副本无状态 |
| Agent Server | 半有状态（沙箱） | ⚠️ 有条件 | 与 sidecar 1:N 联动 + 共享 workspace + 亲和路由 |
| Postgres / Temporal | 有状态 | ❌ 单写/单数据 | PgBouncer 连接池 + 只读副本；Temporal 扩进程不扩数据 |
| LLM 网关 | 无状态（外部） | ⚠️ 上游配额 | 客户端退避 + 熔断，**不能无脑扩 sidecar 打爆上游** |

---

## 2. 指标采集链路

| 组件 | 采集端点 | 指标（Prometheus 命名） | 采集方式 |
|---|---|---|---|
| api | `GET /api/v1/metrics/http` | `dlc_api_http_qps` / `dlc_api_http_in_flight` / 按路由延迟 | 进程内计数（QPS 1 分钟滑动窗口）；Prometheus 直接抓 JSON 端点需 **json_exporter**，或经网关侧 nginx ingress 指标采集 |
| api（网关侧） | nginx ingress | `nginx_ingress_controller_requests` / `..._request_duration`（p99） | 标准 ingress Prometheus 注解；p99 延迟建议从这里采 |
| sidecar | `GET /v1/metrics/in-flight` | `dlc_sidecar_in_flight` / `peak` / `total` / `max_concurrency` | JSON 端点，json_exporter / scrape shim 转 Prometheus 文本 |
| worker | Temporal server `GET /metrics` | `temporal_worker_task_queue_backlog` | Temporal 官方指标，Prometheus 抓取 |
| 各组件 | — | CPU / 内存 | metrics-server（resource 指标，HPA 内建） |

> `GET /api/v1/health` 只回 `{ok, service}`（无 QPS）；`/api/v1/metrics/*` 是业务聚合
> （BHS/门禁/失败模式），均**不含** HTTP 流量指标 —— 故 Phase 3 新增
> `GET /api/v1/metrics/http` 补齐 QPS/in-flight/延迟，供 api HPA 采集。

---

## 3. 各组件扩/缩策略（阈值 / min / max）

> 阈值均为**压测标定起点**（deployment-architecture.md §5.2）；上线前按单实例容量压测重标定。

| 组件 | 首选指标 | 扩阈值 | 缩阈值 | min / max | 策略 |
|---|---|---|---|---|---|
| **api** | ① QPS ② p99 延迟 ③ CPU | QPS 持续 **3min** > 80% 单实例承载（示例 100/副本）；CPU > 70% | QPS < 30% 且 CPU < 70% 持续 **10min** | **2 / 10** | 双指标（QPS + CPU）任一超即扩；缩容慢速（每次 -1）。p99 > 500ms 且 CPU 低 → 查慢查询而非扩容 |
| **worker** | ① task queue backlog ② 活跃 workflow 数 | backlog 持续 **5min** > 0 且增长 | backlog = 0 持续 **10min** | **2 / 20** | Temporal 天然分发，多副本即消费加速；缩容安全（workflow 状态在 history） |
| **sidecar** | ① **in-flight** ② 线程池排队深度 ③ CPU | in-flight 持续 **3min** > 80% × max_concurrency（默认 4 → 阈值 3，实际 75%） | in-flight < 30%（≈1）持续 **10min** | **1 / 8** | **当前**必须会话亲和 + 共享卷（待 ADR-011 D3 改造为按 run 隔离 workspace 后取消）；缩容排空（见 §5）；封顶 8 防无脑扩打爆上游 |
| Agent Server | ① 活跃 conversation 数 ② 内存 | 活跃 conversation > 压测值（示例 10/实例）持续 3min | — | 与 sidecar 1:N 联动 | OpenHands 沙箱有状态，conversation 数 = 承载量；随 sidecar 扩缩路由 |
| Postgres | ① 连接数（PgBouncer 池占用）② 慢查询 | 连接 > 80% 池上限 → 告警 + 扩池/加 replica | — | **不自动扩缩**（单写） | 只读副本扩缩（看板/度量读走 replica）；写路径固定 |
| Temporal | ① history shard 负载 ② 持久化延迟 | shard 不均 → 扩 server 进程 | — | 多进程（frontend/history/matching） | 有状态，扩进程不扩数据 |
| LLM 网关 | ① RPM/TPM ② 429 率 | 429 率 > 5% → **降我方并发**而非扩 sidecar | — | 外部配额 | 客户端指数退避 + 熔断；与供应商协调配额 |
| web | 静态 QPS | — | — | CDN/nginx 多副本 | 纯静态，CDN 缓存为主 |

**扩缩冷却（HPA behavior，见 k8s/hpa-example.yaml）**：
- scaleUp `stabilizationWindowSeconds`：api/sidecar 180s、worker 300s —— 防单点抖动误扩；
- scaleDown：统一 600s（10min）+ 每次最多 -1/-2 —— 慢缩防震荡；
- **任何组件都不缩到 0**（min ≥ 1/2），AI 执行随时可能来。

---

## 4. 多副本怎么跑（三种路径）

| 路径 | 命令/做法 | 适用 |
|---|---|---|
| ① 本地进程 | api/worker 无状态：pm2 cluster / systemd 多进程；sidecar 与 Agent Server 走同一 workspace 卷 | 联调/测试 |
| ② docker compose | `docker compose -f docker-compose.mvp.yml -f docker-compose.scale.yml up -d --scale api=3 --scale worker=2 --scale sidecar=2`（⚠️ 需先补 packages/*/Dockerfile，Phase 2 产物） | 单机多副本验证 |
| ③ K8s（生产） | `kubectl apply -f k8s/hpa-example.yaml`（自动扩缩） | 生产 |

- **api**：无状态，任意扩；多副本共享同一 Temporal + Postgres。
- **worker**：同一 taskQueue 多副本由 Temporal 分发，任意扩。
- **sidecar**：**每 run 一个一次性沙箱，无会话亲和**（ADR-011 已落地）。

### 4.1 sidecar 的伸缩前提（口径变更，ADR-011 已落地）

早期设计假设「sidecar 常驻 + 会话亲和」，理由是 workspace 按 `conversation_id` 落盘，
同一会话的并发写会互踩 git index.lock。该假设**已作废**：

| 旧前提 | 现状 |
|---|---|
| workspace 按 `conversation_id` | 按 **`runId`**（`projectId:stageId:attempt` 派生）；`workspace_base/<runId>/`，索引在 `_runs/<runId>.json` |
| 必须会话亲和路由 | **不需要**。同一 run 只可能由一个 sidecar 实例处理；跨 run 天然隔离 |
| 常驻实例池 + 预热 | **不留预热池**。按 run 创建、执行完销毁；从零扩容靠 Karpenter（镜像启动即冷启动成本） |
| 缩容要先 drain 会话 | 缩容即放弃该 run，由 Temporal 重试到新实例（见 §5.2） |

因此多副本部署只剩三个硬约束：

1. **共享卷**：`workspace_base` 必须是共享卷（compose 命名卷 `dlc_workspace_shared` / k8s PVC-NFS/EFS），
   否则 run 重试落到另一副本时读不到上次产物；`_runs/<runId>.json` 就在同一卷下。
2. **SSH key 目录**（`DLC_SSH_KEY_DIR`，含 `{teamId}/id_rsa`）以**共享卷只读**挂到所有副本。
3. **并发封顶**：单实例并发信号量 `DLC_MAX_CONCURRENT_STAGES`（默认 4，与
   `/v1/metrics/in-flight` 的 `max_concurrency` 同源，HPA 阈值按它算），防打爆 LLM 上游。

> 历史兼容：`/v1/artifacts/content` 仍支持老的 `conversation_id` 目录（`candidate_keys` 回落），
> 所以改造前产生的 workspace 不会读不到；新 run 一律落 `runId` 目录。

### 4.2 伸缩依据

**不看 CPU**。沙箱多数时间在等 LLM 返回，CPU 打不满，按 CPU 扩容只会扩出一堆闲置副本。

| 组件 | 扩容信号 | 说明 |
|---|---|---|
| worker | Temporal taskQueue backlog（`temporal_task_queue_depth`） | 排队深度是真实压力 |
| sidecar | 待执行 run 数（准入在 worker，队列深度传导） | 一个 run 一个沙箱，副本数 ≈ 并发 run 数 |
| api | QPS（HPA CPU 兜底即可） | 无状态，扩容成本低 |

LLM 配额是硬上限：并发 run 数超过上游配额时，扩容只会把限流错误放大。**超配额的扩容是负收益**，
所以 `DLC_MAX_CONCURRENT_STAGES` 与配额同源配置，HPA 上限也按配额设。

---

## 5. 缩容注意事项（重点）

> Phase 3 验收标准：「压测触发自动扩缩，**无 AI 执行中断**」（deployment-architecture.md §7）。

### 5.1 进行中的 stage 不中断 —— 分层保证

| 层 | 机制 | 说明 |
|---|---|---|
| **worker** | Temporal durable execution | workflow 状态在 Temporal history；缩掉一个 worker，其 Activity 由心跳/startToClose 超时 + retryPolicy 重试到其他 worker —— **天然安全** |
| **sidecar** | run 级沙箱 + 优雅关停（drain） | 一个 run 一个沙箱、无亲和；缩容前**排空**在跑 run（见 5.2）。被强行缩掉的 run 由 Temporal 重试到新实例，代价是重跑该 stage |
| **Agent Server** | 跟随 sidecar 生命周期 | 与沙箱 1:N 联动，不独立缩容 |

### 5.2 sidecar 缩容排空（drain）流程

> ADR-011 后不再有「亲和把会话钉在副本上」这层保护，drain 是**唯一**避免中断的手段。
> 排空失败的 run 会重跑整个 stage（attempt +1），所以 stage 必须保持幂等。

1. **PDB**：`PodDisruptionBudget minAvailable: 1`（hpa-example.yaml 尾部），缩容不能把
   sidecar 缩没（AI 执行随时可能来）。
2. **优雅关停**：Deployment 配 `terminationGracePeriodSeconds > 最长 stage 时长`
   （`DLC_SIDECAR_TIMEOUT_MS`，默认 10min）；sidecar 收到 SIGTERM →
   停止接收新 `/v1/stages/run`（健康检查转失败，从 LB 摘除）→ **等在跑 stage 完成** → 退出。
3. **HPA 慢缩**：scaleDown 每次最多 -1、stabilization 600s —— 给排空留时间；
   k8s 优先终止 in-flight 少的副本。
4. **不缩到 0**：minReplicas ≥ 1。

### 5.3 其他缩容红线

- **api 内存模式不缩也不扩**：内存模式只能单实例（C1）；扩缩只在 Temporal 模式下有意义。
- **agent-server 不独立缩**：与 sidecar 1:N 联动（sidecar 会话亲和 → agent-server 路由）。
- **Postgres/Temporal 永不自动缩**：单写/单数据，靠资源升级或分片。
- **缩容前看观测**：确认无 in-flight（sidecar）/ 无 backlog（worker）/ QPS 低位（api）
  持续 ≥ 10min 再缩；指标采集端点在 §2。

---

## 6. 压测标定（上线前必做）

- api：单实例容量压测 → 标定「80% 承载 QPS」与「p99 基线」（示例 100 QPS/副本）；
- sidecar：标定单实例 in-flight 上限（默认 40 线程）→ 阈值 = 80%（32）；
- worker：确认 backlog 增长斜率与单 worker 消费速率的关系。
- 标定方法建议：k6/vegeta 打 `/start`（Temporal 模式）+ 观察 `/api/v1/metrics/http` 与
  `/v1/metrics/in-flight` 的 peak，取「p99 拐点」为单实例承载。

---

## 7. 相关文件

| 文件 | 内容 |
|---|---|
| `docs/deployment-architecture.md` | 指标设计（§5）/ 横向扩展评估（§2）/ 阶段计划（§7） |
| `deploy/docker-compose.mvp.yml` | 有状态依赖单副本基线（deploy.replicas: 1 显式声明） |
| `deploy/docker-compose.scale.yml` | api/sidecar/worker 容器化多副本参考（共享卷 + 健康检查） |
| `deploy/k8s/hpa-example.yaml` | api/sidecar/worker HPA + sidecar PDB（生产自动扩缩） |
| `deploy/.env.example` | 伸缩相关环境变量（镜像/副本数/并发上限/SSH key 目录） |
| `packages/api/src/http-metrics.ts` | api HTTP 流量指标（QPS/in-flight/延迟） |
| `packages/sidecar/app/metrics.py` | sidecar in-flight 仪表（线程安全计数） |
