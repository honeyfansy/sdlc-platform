# FR-01 状态唯一真源封口 — 写者×键空间×一致性机制枚举表 + traceId 跨进程传播契约 v1

> 日期：2026-08-29 ｜ 角色：系统/数据架构师 ｜ 状态：v1（标注假设项见 §5，需实施前复核）
> 封口对象：Phase 6 风险 FR-01（状态唯一真源稀释，★★★）与 FR-04（双进程 traceId 传播契约缺失）
> 输入依据：`系统架构设计报告-ai-dlc-l2-v1.md`（§6.3/§8）、`reports/Phase5-交叉挑战轮-质量属性分析师-QC验证.md`（挑战 3 + R-05/R-08）、`reports/Phase4-多视图生成-技术架构师-view卡片.md`（V-API-05/V-OBS-01/02/03）、`接缝设计-编排层与引擎契约-v0.3.md`（契约#1/#2/#5）、`部署架构决策-云化与高可用-v1.md`、`poc-sidecar/PoC报告.md`、`poc-temporal/PoC报告.md`、`@temporalio/interceptors-opentelemetry` 源码（node_modules 实证）
> 效果：QC-01 三个稀释口（锁载体/requestId/多写者）与 QC-02 唯一硬缺口（traceId 契约）→ 全部有可检查落点，纳入 QC-01 负面检查。

---

## 〇、总则（先立三个不变量，枚举表是它们的检查清单化）

1. **I-1 每键唯一写者**：每个"数据键"有一个且仅有一个逻辑写者；多实例形态下"逻辑唯一"由**幂等键唯一性**（版本号/事件序号/业务复合键）保证，不依赖"恰好只有一个实例在跑"的假设。
2. **I-2 写者纪律优先于锁**：能用"唯一写者 + 原子写/CAS"解决的，不引入锁；锁只用于**非 workflow 写者**的互斥场景；锁载体一律 DB 租约（RDS GET_LOCK 短事务 / 租约表长任务），**不得落边车进程内自建**（QC-01 违反信号）。
3. **I-3 状态权威分层**：Temporal 事件历史 = 凭证源 → workflow 状态/pipeline.json = 执行真相 → 读模型/审计/事件 = 可重建投影。投影写入**不得作为状态转移的前置条件**（挑战 1-③：MySQL 投影只做异步副本）。

**枚举方法**：逐键回答 5 问 —— 写者是谁（逻辑/物理）/ 是否天然串行 / 用什么机制兜多实例 / 需不需要锁 / 兜底是什么。下表即实施期 QC-01 负面检查清单（"写者≠表列 → Lint/测试失败"）。

---

## 一、写者 × 键空间 × 一致性机制 枚举表（核心交付）

> 图例：🔒 = 需要锁；🟡 = 正常情况下不需要锁、CAS/原子写即够，多实例异常时才用兜底；— = 不需要锁（天然串行或 append）。
> "写者"列同时标注**逻辑写者（唯一性语义）**与**物理写者（多实例形态）**。

| # | 数据键（键空间） | 主存储 | 写者（逻辑唯一 → 物理多实例） | 一致性机制 | 需锁 | 兜底 | 负面检查点（QC-01） |
|---|---|---|---|:---:|---|---|---|
| 1 | **pipeline.json**（运行时状态快照，`artifacts/{projectId}/pipeline/pipeline.json`） | 云 S3（对象） | M-ORC-01 workflow 内"pipeline 快照"Activity（**唯一**；同 workflow 事件历史由 Temporal 串行化 → 物理多 worker 下也天然单执行者） | **整对象原子 PUT**（重生成 = 完整覆盖，读端要么旧快照要么新快照）；**禁止读-改-写**（必须从 Temporal 状态推导重生成，绝不基于 S3 旧值增量） | — | S3 版本化（误覆盖可回滚）；**可从 Temporal 事件历史全量重建**；跨区复制 CRR 分钟级滞后（DR 侧校验，FR-07） | 检查点：pipeline.json 只由 01 快照 Activity 写；任何"边车直写 / Fastify 直写 / 应用层直写"路径 → 拒绝 |
| 2 | **阶段产物内容**（`artifacts/{projectId}/{stageId}/{artifactId}@{version}.{ext}`） | 云 S3（对象） | 边车上传内容（物理多实例，按 projectId 路由）+ **版本号由 01 分配**（唯一）→ 同一对象 key 只有一个写者（version 唯一即 key 唯一） | **CAS v1**：幂等覆盖写（写前比对 checksum，内容一致不重复写，变化则 version+1）；S3 **条件写**（If-Match/If-None-Match） | 🟡 | S3 版本化；对账 job（S3 list vs ArtifactRef 集，孤儿/悬空检测，fail-closed 阻断消费，FR-07）；CRR 后校验 checksum 可用 | 检查点：version 只能由 01 递增分配；边车不得自编号版本；L1 读 S3 失败 → fail-closed + 告警 |
| 3 | **ArtifactRef 引用**（Temporal history + pipeline.json + artifact_meta） | Temporal / S3 / RDS MySQL | 01（状态登记，**唯一**；内容在 #2，引用在此，Claim Check） | 引用更新随 workflow 状态转移**同动作**（Temporal 事件内原子）；artifact_meta 读模型行级版本（CAS）兜底 | — | 对账 job（#2 同款） | 检查点：ArtifactRef 登记与 S3 PUT 无原子性 → 显式 readiness 状态位（pending/ready/missing，FR-07） |
| 4 | **AC 冻结基线**（`artifacts/{projectId}/req/ac-baseline/ac-v{n}.json`，不可变） | 云 S3（对象） | 冻结审批流（01 状态转移 + 人工审批，**显式升版本**；ac-v{n} 单调递增 = 新 key = 天然无并发写冲突） | **不可变对象** + frozen + checksum 双写；L2 拦截非冻结流写入（写保护规则） | — | S3 版本化 + 对象锁定（WORM，视 N-08 合规强度，A-SEC-4 预留）；分母不可变锚点（ac_version）由版本链保证 | 检查点：ac-v{n} 一经冻结禁止覆盖写；覆盖写请求 → L2 拒绝 + 告警 |
| 5 | **L3 证据**（`evidence/l3/{stageId}/{artifactId}/{attempt}.json`，不可变） | 云 S3（对象） | M-ORC-02（门禁回调，**唯一**；attempt 序号唯一 = key 唯一） | 不可变 append-only；状态只存 evidenceRef（Claim Check） | — | S3 版本化 + 对账（evidenceRef 悬空检测） | 检查点：evidence 只增不改；attempt 序号由 01/02 单调分配 |
| 6 | **读模型 project_snapshot**（PK `(project_id, stage_id)`） | RDS MySQL | **01 的投影 Activity（唯一，workflow 内）**；⚠️ 物理多 worker 下仍由同 workflow 串行 → 唯一成立 | **单写者事务**：与状态转移同动作增量写（InnoDB 事务内）；行级版本（乐观锁 CAS）作多实例兜底 | 🟡 | **可全量重建**（文件/事件为权威源，读模型永远可弃）；CAS 冲突即"单写者纪律被破坏" → 告警 + 重建 | **检查点（硬）**：**禁止 lazy projection**——Fastify/BFF 查询路径只读，任何"查询时顺手写读模型"代码 → Architecture Test 拒绝（挑战 3 稀释口① 封口） |
| 7 | **读模型 artifact_meta**（PK `artifact_id`） | RDS MySQL | 01 投影 Activity（**唯一**，同 #6） | 同 #6：单写者事务 + version 列 CAS；version 与 #2 同源（01 分配） | 🟡 | 可全量重建（从 S3 对象头/ArtifactRef 重建） | 同 #6：禁 lazy projection；version 与 S3 对象 version 一致（对账） |
| 8 | **读模型 gate_summary**（PK `(project_id, stage_id, attempt)`） | RDS MySQL | 01（GateReport 汇聚随状态转移**同动作**写入，**唯一**；attempt 唯一） | 单写者事务；**汇聚结果不得以 MySQL 写入为状态转移前置条件**（挑战 1-③：Temporal 事件内原子，MySQL 异步投影） | 🟡 | 可全量重建（从 GateReport/Temporal 历史）；异步投影允许最终一致 | 同 #6：禁 lazy projection；"判定已落 MySQL 但状态未转移"窗口由 01 汇聚原子性消除 |
| 9 | **读模型 ac_coverage_summary**（PK `(project_id, ac_version)`） | RDS MySQL | 01（覆盖率 = 纯函数 f(ac_baseline, reviewed_maps) 单点计算，**唯一**） | 单写者事务；ac_version 绑定不可变基线（分母不可变锚点） | 🟡 | 可全量重建（重算纯函数）；投影异步 | 同 #6：禁 lazy projection；computed_at 更新仅由 01 |
| 10 | **配置 flow_template 版本行**（PK `(template_id, version)`） | RDS MySQL | M-ORC-05 配置管理服务（**逻辑唯一**；Fastify 控制面**物理多副本**） | **CAS v1 + DB 约束**：每版一行不可变（draft→in-review→active→superseded 状态机）；**active 唯一索引** = 数据库级"一版 active"裁决（并发发布由唯一索引天然串行，无需锁）；发布 = 单事务 | 🟡（仅短事务） | 事务重试 + CAS 乐观锁；版本行不可变（回滚 = 发布新版本，不 UPDATE 旧行） | 检查点：active 唯一索引存在性（DDL 约束）；发布状态机外直写 → 拒绝 |
| 11 | **配置 project_template_snapshot（实例快照）**（PK project_id） | RDS MySQL | 01（实例化时从 active 版本**合并锁定**，**唯一**；每项目一快照不可变） | 实例化单事务创建；templateRef.version 锁定（已运行项目不受模板改版影响，F-1004/§5.7） | — | 快照不可变（重实例化 = 新项目/新快照，产品 opt-in，FR-12） | 检查点：运行中项目 templateRef.version 永不漂移（pipeline.json 与快照一致） |
| 12 | **业务事件表**（门禁/人工/重跑摘要，低量，append-only） | RDS MySQL | 01（workflow 内记账，**唯一**）+ 各产生方 append（物理多 workflow 并行，**键空间按 projectId 天然分区**） | **append-only**（无 UPDATE/DELETE 权限）；事件先行 + 状态可重放（outbox 思想）；eventId（uuid5(workflowId+序号)）**唯一索引去重** | — | 唯一索引防重放；三载体核对任务（JSONL vs 事件表 vs Langfuse，FR-05）偏差告警 | 检查点：事件表无 UPDATE/DELETE 权限（DB 级）；eventId 唯一索引存在 |
| 13 | **审计表 audit_log**（append-only） | RDS MySQL | 01（状态转移 + 审批 Update handler，**同动作原子**）；M-ORC-02 门禁判定写入**待 FR-02 封口**（见 §1.1） | **append-only**；Temporal 事件历史为凭证源（审计表是投影）；审计写入失败**不得回滚状态转移**（异步投影，最终一致） | — | Temporal 事件历史复核重建；核对任务（FR-05） | 检查点：审批决策随 Update 同动作原子（V-SEC-08）；无 UPDATE/DELETE 权限 |
| 14 | **观测事件 JSONL 事实文件**（`events/{projectId}/{yyyy-mm}/trace-{traceId}.jsonl`，**计数权威源** V-OBS-03） | 云 S3 | 编排层 Activity 上报 + 边车（append-only；**键空间按 projectId+traceId 分区**） | append-only；先写 JSONL 再驱动 OTLP 上报（权威源先落）；TraceSummary 计数与 JSONL 对齐 | — | S3 11 个 9 + 版本化（容灾锚点）；核对任务偏差告警；Langfuse 207 补偿（本地队列重传或显式降级标记） | 检查点：TraceEvent 先落 JSONL 后 OTLP（顺序约束）；边车事件显式双写计数（消灭无归属无计数事件） |
| 15 | **边车对话事件**（OpenHands 事件流，本地盘） | 本地盘（缓存）→ 远端 | **处置定案**：见 §1.2 —— **远端持久化（S3 JSONL）+ 本地仅缓存**；"每键唯一写者"退化为"每键唯一实例"的假设**弃用** | append-only + 幂等键（conversation_id/eventId 唯一）去重；本地缓存丢失可**从 conversation 重放重建**（确定性 conversation_id + OpenHands persistence，PoC 实证续跑） | — | 故障丢缓存 + 告警（N-02 口径：丢的是"缓存"非"执行记录"）；重放路径 = conversation_id 确定性锚点 | 检查点：边车不建文件锁/进程锁（PoC finding 6 只在单实例成立）；多实例独立 persistence 根 |
| 16 | **Temporal 事件历史**（workflow 状态真源） | RDS MySQL（temporal 分库） | Temporal server（托管，**唯一**） | Temporal 托管（事件历史不可变 append-only；Update/Signal 排队串行化 = 每 workflow 单执行者） | — | RDS Multi-AZ + PITR；blob 导出（数据不锁定，FR-10） | 检查点：workflowId 确定性 + REJECT_DUPLICATE（显式配置，SDK 默认 ALLOW_DUPLICATE 是坑） |
| 17 | **TraceSummary**（workflow 状态内观测摘要） | Temporal（workflow 状态） | 01（workflow 内记账，**唯一**；只存计数 + traceStoreRef，Claim Check，防事件历史膨胀） | workflow 状态天然串行 + 确定性（workflow 内不写时间戳日志） | — | 全量事件在外（JSONL/Langfuse），TraceSummary 可重建 | 检查点：workflow 状态不存全量事件数组（V-OBS-03） |

### 1.1 待封口联动项（本表依赖 FR-02 的 2 格，非本任务范围但必须挂账）

- **审计表写者 M-ORC-02 门禁判定**：challenge 1-③ 要求"GateReport 汇聚随 workflow 状态转移同动作（Temporal 事件内天然原子），MySQL 投影只做异步副本"——本表 #8/#13 已按此定；审计表"01 + 02 双写者"的**原子失败语义（回滚 or 核对）二选一**仍属 FR-02，实施 01 前必须定（§8.3 未解决 #5）。
- **配置变更只对新项目生效**：产品确认（opt-in 重实例化）属 FR-12，不影响本表写者定案。

### 1.2 边车对话事件处置定案（FR-08 封口）

**结论：弃用"每键唯一实例"假设，改为"每键可重放"**：

| 项 | 定案 |
|---|---|
| 事件流主载体 | 远端 S3 JSONL（`events/{projectId}/{yyyy-mm}/trace-{traceId}.jsonl`，与观测事件同域合并或同构）——事件先落远端，本地仅缓存 |
| 本地盘角色 | 纯缓存（断点续跑热数据），故障只丢缓存不丢执行记录（N-02 口径：执行记录 = 远端 JSONL + conversation 可重放） |
| "每键唯一实例"假设 | **显式弃用**：本地盘形态下没有锁也没有 CAS，"每键唯一写者"退化假设不成立 → 用**幂等键唯一性**（确定性 conversation_id = uuid5(projectId/stageId/goalRef) + 事件 eventId 唯一索引）替代实例身份保证 |
| 路由漂移 | projectId 一致哈希路由 + 幂等键去重兜底（漂移 → 双写被唯一索引吸收 / 断档被重放路径修复） |
| 兜底 | 故障丢缓存 + 告警 + 从 conversation 重放重建（PoC 实证：kill -9 → 重启 → 事件 6→6 完整恢复） |
| 负面检查 | 边车禁止自建文件锁/进程锁（PoC finding 6 的 RUN_LOCK 仅 PoC 级，多实例下作废）；多实例独立 persistence 根 |

> 备选（若产品接受更弱口径）：显式接受"故障丢事件 + 告警"并相应调整 N-02 口径 —— **不推荐**，与云化 HA 目标直接冲突，且重放路径成本已实证为 0（conversation_id 确定性）。

---

## 二、锁 / 租约载体定案（FR-01 稀释口① + FR-08 缓解③）

**定案：锁载体 = DB 租约（RDS GET_LOCK 短事务 / 租约表长任务）；不得落边车进程内自建（QC-01 违反信号）。**

### 2.1 锁场景枚举（哪些写者真需要锁、哪些 CAS 可解、哪些天然串行）

| 场景 | 需要锁？ | 载体 | 理由 |
|---|---|:---:|---|
| workflow 内一切写（pipeline.json / 读模型 / 事件 / 审计 / ArtifactRef） | ❌ 不需要 | — | Temporal 事件历史串行化：同 workflow 的 Update/Signal 排队进入，物理多 worker 下仍单执行者（sticky execution）→ "每 workflow 单写者"天然成立 |
| 跨 workflow 防双跑（同 project 同 stage 二次触发） | ❌ 不需要锁 | 状态守卫（主）+ REJECT_DUPLICATE（workflowId 确定性） | 三层防双跑（状态快照守卫 → 锁/租约 → 确定性 conversation_id）中，**锁只是第三层兜底**；workflow 内发起 run 由 Activity 串行，锁仅防"非 workflow 写者"路径 |
| **配置并发发布**（Fastify 多副本） | 🟡 不需要 GET_LOCK | **active 唯一索引 + 单事务** | DB 唯一约束即天然串行裁决点（一个模板只能一个 active）；CAS 乐观锁兜事务冲突。GET_LOCK 仅当发布事务内还需跨表检查时作短事务保护 |
| **AC 冻结审批** | ❌ 不需要 | 版本号递增（新 key） | ac-v1 → ac-v2 是新对象 key，无并发写同一 key 场景 |
| **对账/核对/全量重建 job**（FR-05 三载体核对、FR-07 孤儿对账、读模型重建） | ✅ **需要** | **租约表**（job 级租约：lease 表 + 心跳续租 + 过期回收） | 多实例定时 job 并发跑同一 project 的重建 → 双跑重建会并发写读模型（违反 I-1）。长任务（分钟级）GET_LOCK 不合适（占连接） |
| **边车 run 互斥**（同 conversation_id 被两个实例同时执行） | 🟡 兜底层 | 编排层状态守卫（stage in-progress 拒绝二次触发）为主；**租约表**兜底（run 级租约，非 GET_LOCK） | run 由 Activity 发起 = workflow 串行，正常不需要；仅"非 workflow 触发路径"（如 confirm 重放）需租约兜底。**边车不自建锁** |
| 一次性短事务互斥（秒级内，如幂等注册检查） | 🟡 偶用 | **GET_LOCK**（`GET_LOCK(name, timeout)` + 专用连接或验证连接池行为） | 仅明确短事务场景；**长持锁禁止**（agent run 分钟级会占用连接池 → 池耗尽，FR-08）；连接池 COM_RESET_CONNECTION 可能释放锁 → 必须验证池配置或用专用连接 |

### 2.2 载体适用性矩阵（定案）

| 载体 | 适用 | 不适用 | 实施约束 |
|---|---|------|------|
| **workflow 状态/事件历史** | 一切 workflow 内一致性（天然串行，零锁） | 非 workflow 写者互斥 | 无（Temporal 托管） |
| **CAS / 乐观锁（行版本 / S3 条件写）** | 多实例写者兜底（读模型、配置发布、产物覆盖写） | 长任务互斥；需要互斥排除而非"后写覆盖"的场景 | 冲突即告警（CAS 冲突 = 单写者纪律被破坏的信号） |
| **active 唯一索引 + 单事务** | 配置发布串行裁决 | — | DDL 约束 + Architecture Test 检查 |
| **GET_LOCK** | **仅短事务**（秒级）一次性互斥 | 长持锁（分钟级）、高频路径 | 验证连接池行为（H3）；建议专用连接持锁或 `GET_LOCK` 后立即释放；禁在边车/Activity 长路径使用 |
| **租约表**（lease: key, owner, expires_at, heartbeat） | **长任务互斥**：对账 job、核对 job、全量重建、run 兜底 | 高频短互斥（开销高于 GET_LOCK） | 心跳续租 + 过期回收 + owner 冲突即让位；租约表 = 自研业务表（RDS MySQL，与读模型同库） |

> **判据一句话**：workflow 内 = 零锁（事件历史串行）；非 workflow 写者 = 优先唯一索引/CAS；真需要互斥时 = 短事务 GET_LOCK / 长任务租约表；**任何进程内自建锁（边车 flock/内存锁）都是 QC-01 违反信号 → Lint 拒绝**。

---

## 三、requestId 生成规则定案（FR-01 稀释口④）

**定案：requestId = 语义内容哈希（不含时间戳）+ Fastify 单一生成方，BFF 只透传。**

| 项 | 定案 | 理由 |
|---|---|------|
| 生成方 | **Fastify 控制面（唯一）**；BFF/应用层若已生成则**只透传**（`X-Request-Id` 或 `Idempotency-Key` 头） | 多副本各自随机生成 → 同一决策两次重试不同 ID → Temporal Update updateId 去重失效 → 状态机双转移/双重审批（挑战 3 稀释口④） |
| 生成规则 | **内容哈希**：`requestId = sha256(canonical(projectId + stageId + action + actor + payload))[:32]`，**不含 timestamp** | 语义稳定：同一决策（含网络重试、用户重复点击）→ 相同 requestId → Update updateId 幂等去重生效。**requestId 不含 timestamp**：timestamp 参与 hash 会使"同一次决策的两次提交"产生不同 requestId，反而破坏去重目标本身（见 §5 假设 A1） |
| 幂等锚点 | 审批 Update：`updateId = requestId`（Temporal Update 原生 updateId 去重）；重跑 Signal：requestId 入 args 由 01 handler 幂等化 | 挑战 3 建议 + V-API-01 已有"写命令带 requestId 由 01 Update handler 幂等化" |
| 回传 | Fastify 首次接收生成后**响应头回传 requestId**（客户端重试时透传同一值） | 网络层重试与业务层幂等解耦：网关重试透传同一 requestId，不触发二次语义 |
| 记录 | requestId 入审计行 + Update/Signal args（Temporal 事件历史持久化，可复核） | N-08 审计链 + 排障 |
| 负面检查 | 写命令无 requestId → Fastify 拒绝（422）；requestId 随机 UUID → Lint 拒绝 | QC-01 负面检查落点 |

> ⚠️ 依赖确认（QC H2）：Temporal Update 的 `updateId` 去重行为需 PoC 实证（同 updateId 重复调用是否幂等返回）。若 Temporal 侧去重不成立，则由 01 Update handler 在 workflow 状态内用 requestId 做显式幂等（幂等表/已处理命令集），两者择一为最终防线。

---

## 四、traceId 跨进程传播契约（FR-04 封口）

### 4.1 已验证事实（`@temporalio/interceptors-opentelemetry` 源码实证，poc-temporal/node_modules）

| # | 事实 | 证据 | 结论 |
|---|---|------|------|
| T1 | 客户端拦截器 `OpenTelemetryWorkflowClientInterceptor` **只实现了 `start()`**，`WorkflowClientInterceptor` 接口的 `startUpdate/signal/signalWithStart` **均未实现** | `src/client/index.ts` 仅 override `start`；`client/lib/interceptors.d.ts` 接口含 `startUpdate/signal/signalWithStart/...` | **Update/Signal 调用不会自动携带 OTel trace context** → traceId 必须**显式进 Update/Signal args（契约 schema）**，由 Fastify 侧写入 |
| T2 | workflow→Activity 传播存在：ActivityInboundInterceptor 从 Temporal headers 的 `_tracer-data` 提取 OTel context（`extractContextFromHeaders`），workflow 侧调度 Activity 时经 `headersWithContext` 注入（`otel.propagation.inject`） | `src/worker/index.ts` + `src/instrumentation.ts`（TRACE_HEADER = '_tracer-data'） | workflow→Activity span 父子链**可自动成立**（前提见 T3） |
| T3 | 传播载体 = `otel.propagation.inject/extract`（全局 propagator）；**`@opentelemetry/api` 默认全局 propagator = `NoopTextMapPropagator`**（`build/src/api/propagation.js`） | 源码：`const NOOP_TEXT_MAP_PROPAGATOR = new NoopTextMapPropagator()` | **默认不传播任何内容**——worker 与 Fastify 两进程都必须显式 `propagation.setGlobalPropagator(new W3CTraceContextPropagator())`（+ W3CBaggage 可选），否则 T1/T2 全部静默失效（noop） |
| T4 | workflow 侧 span 在 isolate 内创建，经 `makeWorkflowExporter` 注入导出（`SerializableSpan` → ReadableSpan），workflow 根 span 继承 client 注入的 context | `src/worker/index.ts` + `src/workflow/span-exporter.ts` | 同一 traceId 贯穿 client→workflow→activity 的链路机制成立（W3C 化后） |
| T5 | Langfuse OTLP ingest 端点 `/api/public/otel/v1/traces` + OTel SDK 原生导出（v4 头 + 207 解析） | poc-langfuse 验证报告；接缝 v0.3 契约#5 | 两通道（编排层 OTLP + 边车 OTel 直出）都收敛到 Langfuse，**汇合点 = 同一 traceId** |

### 4.2 完整传播链（逐跳，定案）

```
[1] 浏览器/BFF ──HTTP──▶ Fastify 控制面（多副本 + LB）
    · 请求带 W3C traceparent 头（OTel 标准；无则 Fastify 生成根 traceId）
    · X-Request-Id（运维）/ Idempotency-Key（幂等，§三）并行，互不替代

[2] Fastify（控制面 span = 根或子 span）
    · 解析 traceparent → 提取 traceId → 写入 Update/Signal args（进契约 schema！T1 补位）
    · 同进程内 otel.context.with(提取的 context) 包裹调用 → 自定义 startUpdate/signal 拦截器
      （或客户端 SDK 埋点）继承同一 traceId
    · 命令：approve/reject/request-changes = Temporal Update（updateId=requestId）
            retry-stage = Temporal Signal（args 带 traceId + requestId）

[3] Temporal Update/Signal → workflow 事件（Temporal 事件历史持久化 = 审计可复核）
    · Update/Signal args 的 traceId 由 01 Update/Signal handler 显式取出
    · 存入 workflow 状态（命令记录 / TraceSummary），此后该命令产生的所有后续
      stage/gate/human-gate span 以该 traceId 为根上下文（手动注入 OTel context，
      因为 T1：Update/Signal 不自动传播）
    · 无 traceId 的命令 → 01 拒绝（422 契约错误，防孤儿 span 产生）

[4] workflow → Activity（官方拦截器自动传播，T2/T3）
    · 前提：worker 进程 setGlobalPropagator(W3CTraceContextPropagator)
    · Activity 内 OTel SDK 创建 stage span，parent = workflow 侧 context → span 树连通

[5] Activity → 边车（HTTP 接缝）
    · POST /v1/stages/run 携带 traceparent 头（接缝契约新增头字段，V-API-02 扩展）
    · StageContext.traceId（契约#1 已有）双保险：头（OTel 标准）+ body 字段（业务可观测）
    · 边车响应 X-Conversation-Id（确定性幂等锚点，PoC 实证）与 traceId 一致

[6] 边车 OTel 直出（第二条通道）→ Langfuse
    · OpenHands/Laminar OTel 直出 tool-call spans：parent = [5] 的 traceparent 提取的 context
    · tool-call span 挂在 stage span 之下 → 与编排层 OTLP 通道在 Langfuse 汇成完整 span 树
    · 汇合前提 = 两条通道使用同一 traceId（由 [5] 的 traceparent 传递实现）

[7] 编排层 OTLP → Langfuse（第一条通道）
    · stage/gate/human-gate spans，OTLP /api/public/otel/v1/traces + v4 头 + 207 解析
    · 先写 JSONL 事实文件再 OTLP（V-OBS-03 计数权威源顺序约束）

[8] 读侧（BFF 查询 trace）＝ 独立 trace
    · 不做 parent 链（读侧无执行上下文）；以 (projectId, traceId) 属性关联执行侧
```

### 4.3 跨通道关联键（定案）

| 通道 | 关联键 | 说明 |
|---|---|:---:|
| 编排层 OTLP（stage/gate/human-gate） | traceId（span 树根）+ projectId 属性 | span 树内部 parentSpanId 组织（V-OBS-01） |
| 边车 OTel 直出（tool-call） | **同一 traceId**（经 traceparent 传递，[5]→[6]）+ projectId 属性 | 两条通道在 Langfuse 按 traceId 自动合并成树；**channel 属性**（`dlc.channel: orchestration | sidecar`）标记来源 |
| 业务事件表 / 审计表 / 读模型 | traceId + projectId 列（必带，V-LOG-02 同款字段） | 业务事实与观测 span 树对账（FR-05 核对任务的一条核对边） |
| BFF 读侧 trace | **projectId + traceId**（V-API-05 ⑤ 定案） | 读侧独立 trace，属性关联，不做 parent 链 |
| 日志 | traceId/projectId/stageId/workflowId 必带（V-LOG-02） | 日志 ≠ 事实源，traceId 是排障锚点 |
| 三载体核对（FR-05） | traceId + projectId + 事件类型计数 | JSONL vs 事件表 vs Langfuse，偏差告警 |

### 4.4 契约 schema 落点（进 @dlc/contracts，T-ADR-004 生成链）

| 变更 | schema 位置 | 内容 |
|---|---|------|
| Update/Signal args 带 traceId | 新增 `CommandEnvelope`（或扩展六类 schema：approve/reject/request-changes/retry-stage 统一信封） | `{ requestId, traceId, projectId, stageId, action, actor, payload, timestamp }` |
| StageContext | 契约#1（已有 traceId 字段，**确认保留**） | traceId 必填 |
| 边车接缝 | V-API-02 扩展 | `traceparent` 头字段进契约（语言无关 JSON 契约的头规范） |
| TraceEvent | 契约#5（已有 traceId/spanId/parentSpanId/spanType） | 补 `channel` 属性（orchestration/sidecar）+ `traceparent` 可选项 |
| 读模型/事件/审计 | DDL 字段 | 必带 trace_id 列（V-LOG-02 对齐）；审计行带 requestId |
| 日志 schema | V-LOG-03 演进（A-LOG-3） | 必带字段清单入契约包 |

> **实施约束（3 条硬性）**：① Fastify 与 worker 两进程都必须显式 `setGlobalPropagator(W3CTraceContextPropagator)`（T3，默认 noop 是最大静默坑）；② Update/Signal 的 traceId 不依赖拦截器（T1），一律走 args 显式传递；③ 采样用 ParentBasedSampler + traceId 比率采样（workflow isolate 侧不采样决策，保证父子采样一致，防孤立 span）。

---

## 五、标注的假设（拿不准 / 需复核项）

| # | 假设 / 不确定项 | 状态 | 影响与复核点 |
|---|---|------|------|
| A1 | **requestId 哈希公式**：`hash(...+timestamp+payload)` 中 timestamp 参与 hash 会使"同一决策两次提交"产生不同 requestId、去重失效 → 采用**不含 timestamp** 的语义内容哈希。若产品语义是"每次点击都是独立动作"，则含 timestamp 亦可——但那样必须依赖客户端透传同一 requestId 处理网络重试 | 推断（逻辑推演） | 影响审批/重跑幂等语义；实施前与产品确认"重复点击 = 一次决策"的语义 |
| A2 | **Temporal Update updateId 去重行为**（QC H2）：同 updateId 重复调用是否幂等返回未 PoC 实证 | 未验证 | 若不成立 → 01 handler 内显式幂等（workflow 状态存已处理 requestId 集）为最终防线；建议实施前 PoC |
| A3 | **GET_LOCK 连接池行为**（QC H3）：COM_RESET_CONNECTION 是否释放锁、长持锁占连接——取决于池配置 | 未验证 | 决定 GET_LOCK 使用面；短事务 + 专用连接可消除风险；长任务一律租约表 |
| A4 | **边车事件远端持久化路径**：观测事件 JSONL（`events/{projectId}/{yyyy-mm}/trace-{traceId}.jsonl`）与边车对话事件是否同桶同构合并，还是独立域 | 待定（不影响写者定案） | 影响 S3 桶布局与对账 job 的 key 空间；建议与 FR-05 核对任务同批定 |
| A5 | **Temporal SDK 版本**：源码实证基于 poc-temporal node_modules 的 `@temporalio/interceptors-opentelemetry`（v1.x）；SDK 升级可能改变拦截器接口（如 startUpdate 实现补全） | 版本依赖 | 实施时锁定 SDK 版本 + 契约回归；若官方补全 startUpdate/signal 拦截器，args 显式传递仍保留（双保险） |
| A6 | **读模型禁 lazy projection 的实现手段**：Architecture Test（monorepo lint）+ 查询路径只读类型约束，具体工具未定 | 建议 | QC-01 负面检查落点；与 FR-11 模块边界 lint 同批实施 |
| A7 | **审计表双写者（01+02）原子失败语义**：回滚 vs 核对二选一 | 未定（FR-02） | 本表 #13 已按"审计不阻塞状态转移（异步投影）"定，FR-02 封口时复核 |
| A8 | **workflow 内手动注入 OTel context 的实现细节**（[3] 跳）：workflow isolate 内从 args traceId 构造 span context 的 API 行为（`otel.trace.setSpanContext` + `context.with`） | 推断 | 需实施期 1 人天验证；备选 = 不依赖 context，TraceEvent 显式字段传递（契约#5 已支持），Langfuse 侧按 traceId 归树 |

---

## 六、结论（封口效果）

| 封口项 | 定案摘要 | 效果 |
|---|---|------|
| FR-01 写者枚举 | 17 个键空间逐格定案（§1 表）；读模型 = 01 投影 Activity 唯一写者 + **禁 lazy projection**（硬检查点）；配置 = active 唯一索引 + CAS；审计/事件 = append-only + 幂等键 | QC-01 稀释口"多写者未枚举"关闭；清单可作 Architecture Test 断言 |
| FR-01 锁载体 | DB 租约（GET_LOCK 短事务 / 租约表长任务）；workflow 内零锁；边车禁自建锁 | QC-01 稀释口"锁载体未定"关闭；FR-08 缓解③落地 |
| FR-01 requestId | 内容哈希（不含 timestamp）+ Fastify 单一生成方 + BFF 透传 + updateId=requestId | QC-01 稀释口"requestId 生成方未定"关闭 |
| FR-04 traceId 契约 | 8 跳传播链 + 跨通道关联键（projectId+traceId）+ 3 条硬实施约束 + schema 落点清单（§4） | QC-02 唯一硬缺口关闭（改判条件①达成）；V-API-05 草案升级为契约 |

**遗留（不阻塞本封口，实施前必须）**：A2（updateId 去重 PoC）、A3（GET_LOCK 池行为验证）、A7（FR-02 审计原子语义二选一）、多 worker 写并发压测（FR-01 缓解策略④，实施验证项）。
