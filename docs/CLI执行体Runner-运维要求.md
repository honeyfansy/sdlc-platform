# CLI 执行体 Runner 运维要求

> 范围：`packages/runner`（镜像 `dlc-cli-runner:local`，`DLC_CLI=claude|codex` 选驱动）部署成
> `claude-code-runner` / `codex-runner` 两个服务的运维约束。
> 对应部署：`deploy/docker-compose.mvp.yml`（单副本起步）、`deploy/k8s/runner-example.yaml`（参考 manifest）。

## 1. 无状态、可水平扩缩

- runner **无跨请求持久状态**：每个 run 的 `RunState`（run_id → status/result）只活在单副本进程内，不落库、不共享。
- 因此**扩副本 = 扩并发吞吐**，副本之间无状态同步、无主从、无分布式锁。
- 前提：多副本必须挂**同一共享 workspace 卷**（compose 用宿主目录 `./openhands-workspace`；k8s 用 PVC `dlc-workspace`，等价 NFS/EFS），保证任意副本都能读写同一批产物，sidecar 收集产物不受副本位置影响。
- 推荐形态：k8s Deployment `replicas >= 2` + 按 in-flight（`GET /v1/metrics/in-flight`，与 sidecar 同款指标）做 HPA；单副本 compose 仅作本地联调。

## 2. 亲和键 = `X-DLC-Conversation-Id`（`upstream-hash-by` 一致哈希）

- 同一个 `conversation_id`（上游 `uuid5` 确定性生成，幂等/续跑锚点）的**多次请求必须落到同一副本**，避免同 conversation 并发跑出两份产物互踩、或续跑找不到进行中 run。
- 用 ingress-nginx 的 **`upstream-hash-by`** 做一致性哈希（**社区版即可，非 plus**）：

  ```yaml
  annotations:
    nginx.ingress.kubernetes.io/upstream-hash-by: "$http_x_dlc_conversation_id"
  ```

  sidecar 已在请求头 `X-DLC-Conversation-Id` 携带该 id（见 `packages/sidecar/app/cli_runner_executor.py` 的 `_headers`）。
- 注意：`upstream-hash-by` 是「按请求头值哈希」而非「会话粘滞」，换副本/换环境需保证头名一致；若网关换成 Traefik/其他 LB，需自行实现等价的一致哈希（如基于该头做 ring hash）。

## 3. 缩容优雅排空（等 in-flight run 完成）

- 缩容**不能打断进行中 run**（一个 stage 可能跑数百秒），否则产物写一半、状态丢失、上游 `X-DLC-Conversation-Id` 续跑被破坏。
- 要求：
  1. **优雅关停**：runner 收到 SIGTERM 后停止接收新请求（Readiness 摘除、不再 accept），**等在跑 run 全部收尾**再退出（实现层面需给 `RunManager` 加信号处理/优雅 drain，当前为待补项）。
  2. **grace 时长**：`terminationGracePeriodSeconds >= 最长 run 超时`（默认 `DLC_RUN_TIMEOUT_S=600`），参考 manifest 已设 `600`。
  3. **PDB**：生产多副本建议配 `PodDisruptionBudget`（`minAvailable: 1`），保证任意时刻至少一个副本存活。
- 对比 sidecar（`deploy/k8s/hpa-example.yaml` 尾部 `sidecar-pdb` 同款思路）：先摘流、再排空、后退出。

## 4. 不能无脑扩 runner 打爆 LLM 上游

- runner 的「瓶颈」不在 runner 自身 CPU，而在**下游 LLM 上游**（Claude/Codex 的 rate limit 与配额）。无脑扩副本 = 并发 run 翻倍 = 直接打爆上游限流，触发 429 雪崩。
- 约束（复用 `deployment-architecture.md §6.3` 与 `docs/CLI执行体Runner-设计与资源管理-v1.md` 红线）：
  1. **单副本并发封顶**：`DLC_RUNNER_MAX_RUNS`（默认 8）超限排队，压单个副本爆炸半径。
  2. **副本数封顶**：扩容上限受「上游配额 / 单副本并发」约束，**不是 HPA 随便 max=20**（worker 无此约束，runner 有）。参考 manifest 起步 `replicas: 2`；如需更高，须先确认 LLM 上游 TPM/RPM 配额再定 max。
  3. **三层补偿**：per-run rlimit（内存/超时）+ `DLC_RUNNER_MAX_RUNS` 排队 + Temporal activity retry（sidecar 侧 429/5xx 指数退避）兜底，防止单点打满上游后雪崩。
- 结论：**先量上游配额，再定 runner 副本上限**；扩 runner 的目的是「排队消化 backlog」，不是「无限并发压上游」。
