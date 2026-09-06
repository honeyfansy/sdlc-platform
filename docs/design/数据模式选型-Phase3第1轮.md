# 数据模式选型 — data_architect（数据架构师）Phase 3 第 1 轮

> 工作坊：team-architecture-kata · Phase 3 架构模式选择（patterns）· 第 1 轮
> 角色：data_architect（数据架构师，teal）— 数据模式选型（存储/一致性/事件）
> 依据：`接缝设计-编排层与引擎契约-v0.3.md`（契约#2/#5/§五）、`覆盖率门禁-方案-v1.md`、`需求文档-ai-dlc-l2打包项目-v1.md`、`plat-l2/docs/architecture.md`（文件即协议）

---

## 〇、选型锚点（我基于哪些已定决策，不再重复论证）

| 已定决策 | 出处 | 对数据选型的约束 |
|---|---|---|
| 产物 Claim Check（引擎状态只存 ArtifactRef 引用，内容按需加载） | 接缝 v0.3 契约#2 | 产物存储必须支持"引用 + 按需取回"，且引擎无关 |
| 同 artifactId 覆盖写 + checksum = 活动级 at-least-once 幂等约定 | 接缝 v0.3 契约#2 修订1 | 存储层要支撑"版本递增覆盖写"原语 |
| pipeline.json 由编排层每次流转**重新生成**，对外单一数据源 | 接缝 v0.3 契约#2 | 状态存储 = 派生快照，不是命令源；编排层是唯一写者 |
| 观测事件也 Claim Check（状态只存事件计数/引用） | 接缝 v0.3 契约#5 修订2 | 事件存储承载全量事件，状态不膨胀 |
| AC 冻结基线：`ac-baseline/ac-v{n}.json` 快照 + frozen + checksum + 升版本 | 覆盖率门禁方案 机制1/3 | 冻结存储 = 不可变对象 + 版本链 |
| 事件流年 4M+ 是主要增长源；总量 10-100GB；几十上百项目并行 | 任务背景 / 需求 N-01 | 事件与产物是数据大头，状态是"小头" |
| "文件即协议"：跨 agent/跨阶段交互只走文件契约，Dashboard 零后端 | plat-l2/architecture.md | 状态/产物保持文件契约；新增查询能力不能破坏文件事实源 |

---

## 一、存储模式（Storage Patterns，4 个）

### PD-S1 产物存储：对象存储抽象 + Claim Check → 首期本地文件系统实现，抽象出 ArtifactStore 接口

```
Pattern Decision:
  - 模块: 产物域（全部阶段产物 + L3 evidence + 观测事件文件）
  - 选定模式: 对象存储抽象（ArtifactStore 接口）+ Claim Check（已定案，落地接口）
  - 备选方案:
      A. DB blob（Postgres bytea / Mongo GridFS）— 否决：10-100GB 文本/二进制产物进 DB，拖垮查询与备份；
         且"按需取回"（agent 运行时才拉内容）在 DB 里没有收益
      B. git LFS — 否决：产物是"阶段输出快照"非代码资产，git 的 diff/merge 语义不适用，历史膨胀
      C. 直接裸文件系统不抽象 — 否决：接缝设计"引擎无关、可替换"目标要求存储也对引擎不可见，
         抽象层是 Claim Check 的落点
  - 选择理由:
      · 已定案 Claim Check 需要一个"引用可解析、内容可加载"的存储面，对象存储是最小实现
      · 接口抽象让实现可换：本地 FS（首期单机）→ MinIO/S3 兼容（多实例/多副本）→ 云 OSS（N-07 数据不出内网约束下仍可本地部署）
      · checksum 校验补偿对象存储"无强一致性"的短板（写后读校验）
  - 满足的 QA: N-01 性能（按需加载，不随状态膨胀）、N-03 可扩展性、N-05 安全（引用最小可见）、N-07 合规（本地部署）
  - 受损的 QA: N-02 可靠性（本地 FS 无冗余 → 单点磁盘故障；需备份策略兜底）
  - 冲突模式: 与"状态全量入 Temporal Event History"冲突（正是 Claim Check 要避免的）
```

**落地接口建议**（给 system_architect / technology_architect 的接口面）：

```typescript
interface ArtifactStore {
  put(ref: ArtifactRef, stream: Readable, opts?: { expectVersion?: string }): Promise<{ version: string; checksum: string }>;
  get(ref: ArtifactRef): Promise<Readable>;          // 按需取回
  head(ref: ArtifactRef): Promise<{ checksum: string; size: number; version: string }>;
  delete(ref: ArtifactRef): Promise<void>;           // 仅归档/清理用，禁止业务路径调用
}
```

- **路径规范**：`artifacts/{projectId}/{stageId}/{artifactId}@{version}.{ext}`；`evidence/l3/{stageId}/{artifactId}/{attempt}.json`（接缝 v0.3 已示例）
- **元数据两侧存**：产物头（L1 强制字段）+ ArtifactRef（pipeline.json 引用），checksum 同时落两侧，L1 校验两侧一致
- **版本递增由 put 实现**：`expectVersion` 缺省则覆盖写校验 checksum（内容一致不重写、变化则 version+1）——与契约#2 幂等约定对齐（详见 PD-C1）

**关键权衡**：用"抽象层 + 本地实现"换"引擎无关 + 可演进"；代价是首期多一层接口设计。首期**不建议**直接引入 MinIO（重组件），本地 FS 实现 + 接口抽象即可，MinIO 是部署演进项。

### PD-S2 事件存储：append-only JSONL（首期）→ 明确的量化演进触发条件 + 分片/归档策略

```
Pattern Decision:
  - 模块: 事件域（编排层 TraceEvent span 树 + OpenHands 事件流 + 审计事件）
  - 选定模式: append-only JSONL 文件（按 projectId + 年月分片）+ 演进触发条件清单
  - 备选方案:
      A. 首期即上 Kafka/ClickHouse — 否决：年 4M+ 事件 ≈ 日均 1.1 万行、原始 ~5-7GB/年、压缩后 1-2GB，
         文件系统完全扛得住；为假设的规模引入两个重组件违反"不为数据而数据"（覆盖率方案已砍项同源）
      B. 专用事件存储（EventStoreDB/NATS JetStream）— 否决（演进期也存疑）：本平台事件是"观测/审计事件"
         而非"领域事件"，EventStoreDB 的聚合溯源语义不匹配；演进目标应是"查询引擎"而非"事件存储"
      C. SQLite 事件表（append-only 表 + 索引）— 作为演进第 1 步的候选，见下
  - 选择理由:
      · JSONL append-only 天然满足 N-02"执行记录不丢失"与 N-08 审计（不可变、人工可读、零依赖）
      · PoC 已验证（两份 PoC 均用事件流/JSONL 落盘恢复）
      · 观测事件本身 Claim Check（契约#5 修订2）：状态只存 eventCounts + traceStoreRef，全量在文件
  - 满足的 QA: N-02 可靠性（append-only 不丢）、N-04 可观测性（可结构化导出）、N-08 审计
  - 受损的 QA: N-01 性能（JSONL 顺序扫，无索引查询）——这正是演进触发点
  - 冲突模式: 与"回放/审计按条件秒级检索"需求冲突（触发演进）
```

**演进触发条件（量化门槛，达任一即启动演进评估）**：

| # | 触发条件 | 量化门槛 | 信号来源 |
|---|---|---|---|
| E1 | **检索需求出现** | 回放/审计/监控需按 traceId/projectId/时间范围过滤，且要求 < 秒级响应 | F-1202 回放 UI、SK-07 监控、N-08 审计导出 |
| E2 | **写并发冲突** | 多 worker 并发 append 同一文件出现锁等待/交错（Temporal worker 多实例时） | N-01 多任务并行 |
| E3 | **多消费者需要偏移管理** | BHS evaluator + SK-07 + 成本归因（F-701/702）+ 回放 4+ 个消费者各自全扫 | F-602/F-601/F-701 |
| E4 | **归档策略复杂化** | 需要按保留策略自动清理/压缩，手工脚本撑不住 | N-07 合规留档 |

**演进路径建议**（数据面，技术选型归 technology_architect）：
```
阶段 0（首期）: JSONL 按 projectId + yyyy-mm 分片（events/{projectId}/{yyyy-mm}/trace-{traceId}.jsonl）+ 顺序扫
阶段 1（E1 触发）: 转 Parquet 列式 + DuckDB/SQLite 查询层（只读查询面，写入仍 append）
阶段 2（E2/E3 触发）: ClickHouse（查询）/ Kafka（传输）或 Postgres 事件表；专用事件存储不推荐（语义不匹配）
```

**分片与归档策略**：
- 分片：`events/{projectId}/{yyyy-mm}/`（观测事件按 traceId 归属项目——traceId 由编排层生成时已带 projectId 上下文）；**若某项目事件量异常集中 → 该项目内再按天分片**（假设 A2）
- 归档：热（当前月，可写可读）→ 温（12 个月内，gzip 压缩只读）→ 冷（>12 个月，tar + zstd，按需解压回放）；**事件永不删除**（N-08 审计）；状态/读模型只留引用与计数

**关键权衡**：用"无索引的顺序扫"换"零新增组件 + 不可变审计"；把"何时演进"从拍脑袋变成四条量化触发条件，避免过度设计也避免演进滞后。

### PD-S3 状态存储：pipeline.json 保持文件事实源 + 新增增量索引（读模型）——不整体上 DB

```
Pattern Decision:
  - 模块: 状态域（pipeline.json / StageState / 看板与报告查询）
  - 选定模式: 文件为主（pipeline.json 单一事实源，编排层重生成 + 原子写）+ 轻量增量索引（SQLite 读模型）供查询
  - 备选方案:
      A. 纯文件（现状）— 否决（作为长期方案）：Dashboard/管理层视图/跨项目聚合需扫 100 份 pipeline.json，
         O(N) 全量解析 + 与编排层写并发冲突，N-01 P95 无法保证
      B. 全量上 DB（状态存 Postgres，pipeline.json 仅导出物）— 否决：
         破坏"文件即协议"（agent 兼容、可拆卸、零后端 Dashboard 哲学）；状态是派生快照不是命令源，
         上 DB 不会带来命令侧收益，只带来运维负担与双事实源风险
      C. 文件事实源 + SQLite 增量索引（选定）— 文件契约不变，编排层每次流转后同步写读模型，
         Dashboard/报告/聚合全部查读模型；文件仍是权威，读模型可全量重建
  - 选择理由:
      · 保持"编排层重新生成 pipeline.json"的单一数据源语义（v0.2 澄清），文件契约零破坏
      · SQLite：单文件、零运维、支持 SQL 聚合、事务，贴合"内部平台单机部署 + 文件即协议"
      · 读模型从状态变更增量更新（编排层是唯一写者），非事件驱动——避免双写不一致
  - 满足的 QA: N-01 性能（看板查询走索引）、N-03 可扩展性、N-08 审计（文件可审计）
  - 受损的 QA: 无直接受损；代价是"双写"（文件 + 读模型），由单写者保证一致（PD-C2）
  - 冲突模式: 与"Dashboard 零后端直读文件"冲突——折中：Dashboard 可保留直读 pipeline.json（单项目视图），
              跨项目/聚合视图走读模型
```

**结构化存储选型**：SQLite（首期）→ Postgres（多实例/高并发时，见假设 A1）。与"事件存储阶段 1"共用同一查询技术栈可降低学习成本，但**两者必须物理/逻辑分离**（事件表只 append，状态表可更新，语义不同，混库会让审计不可信）。

### PD-S4 AC 冻结基线存储：不可变快照文件 + checksum + 升版本链（复用 ArtifactStore）

```
Pattern Decision:
  - 模块: 覆盖率门禁数据面（ac-baseline）
  - 选定模式: 不可变快照对象（ac-v{n}.json）+ 双写 checksum + 显式升版本链（机制 1/3 已定案，本决策补存储布局）
  - 备选方案:
      A. AC 存 DB 表（可更新）— 否决：冻结语义 = "分母不可被执行方篡改"（N-08 审计 + 门禁公信力），
         DB 可更新违背不可变，需额外审计表/触发器兜底，不如文件快照直观可审计
      B. 单文件原地覆盖（不升版本）— 否决：与 F-1004 版本化哲学冲突，且基于_on 漂移检测失去比对锚点
  - 选择理由:
      · 快照 = 不可变对象（写后 frozen 标志 + checksum 落两侧：文件内 + pipeline.json 引用），
        L2 规则拦截 frozen 文件写入（机制 1 已定）
      · 升版本链 = 显式创建 ac-v{n+1}（绑定新 req 版本），旧版本永久保留（审计、例外审批可回查）
      · 存储复用 ArtifactStore（Claim Check：pipeline.json 只存 ac-baseline 引用 + checksum）
  - 满足的 QA: N-08 审计、N-07 合规、N-02 可靠性（防篡改）
  - 受损的 QA: 查询不便（快照需加载解析）→ 靠 PD-S3 读模型中的 ac_coverage_summary 兜底
  - 冲突模式: 与"分母可动态调整"需求冲突——已被用户砍掉（ac_diff/豁免机制 D2 不做）
```

**布局**：`artifacts/{projectId}/req/ac-baseline/ac-v{n}.json`；**与 maps_to / based_on 的绑定**：分子计算绑定 `ac_version`，L1 校验 maps_to 引用的 AC 必须存在于冻结清单；用例 `based_on.req_rev` 落后于当前 ac 版本 → L2/编排层阻断（已定案）。**分母不可变是门禁数据流（PD-D1）的源头。**

---

## 二、一致性模式（Consistency Patterns，3 个）

### PD-C1 幂等覆盖写 + 版本递增（last-writer-wins by version）

```
Pattern Decision:
  - 模块: 产物域（同 artifactId 覆盖写，契约#2 修订1 的落地）
  - 选定模式: CAS 语义的版本递增覆盖写——写者携带期望基于版本（expectVersion），
              实际版本不匹配 → 拒绝/重读重写；匹配 → 内容 checksum 一致不重写，变化则 version+1
  - 备选方案:
      A. 每写必新版本（无覆盖）— 否决：打回重执行场景版本爆炸，"最新=当前"语义模糊，且覆盖写是契约已定
      B. 纯最后写入生效（无版本检查）— 否决：并发活动重试（at-least-once）下旧内容可能覆盖新内容
  - 选择理由:
      · 活动级 at-least-once 重放要求"重跑安全"：重放写必须收敛到同一结果（checksum 幂等）
      · 版本递增是"打回重执行 v1→v2"（契约#2 修订2）与"attempts 计数"（StageState）的数据侧支撑
      · 历史内容不丢：覆盖写丢弃的是"状态"，事件流保留"事实"（PD-C3）
  - 满足的 QA: N-02 可靠性（重放安全、防双跑）、N-08 审计（版本链可查）
  - 受损的 QA: 内容历史需从事件流回放（F-1202/1203），不能只依赖产物库
  - 冲突模式: 与"内容级多版本并存"需求冲突——本平台"当前版本 + 事件流回放"已覆盖，无需内容级多版本
```

### PD-C2 快照一致性：pipeline.json 原子写（write-temp-rename）+ 单写者假设

```
Pattern Decision:
  - 模块: 状态域（pipeline.json 重生成）
  - 选定模式: 单写者 + 原子写（同目录临时文件 → fsync → rename）；读端幂等（读时 schema 校验）
  - 备选方案:
      A. 多写者 + 文件锁（flock/Redis 锁）— 否决：pipeline.json 语义上只有编排层写（v0.2"重新生成"），
         加锁只为防御性复杂度；锁与 Temporal 断点续跑交互易出死锁
      B. 乐观锁 CAS（版本号比对）— 作为多实例部署的演进项保留（假设 A1），首期不需要
  - 选择理由:
      · 原子 rename 保证读端"要么旧快照要么新快照"，杜绝半写状态（Dashboard 读到半个 JSON 的故障模式）
      · 单写者假设（编排层）贯穿全部一致性模式，是"文件事实源 + 增量索引"能成立的前提
      · 快照可任意重建（从引擎状态/事件流），重生成是幂等的——写失败只需重试，无需回滚
  - 满足的 QA: N-02 可靠性、Dashboard 数据契约稳定
  - 受损的 QA: 并发更新序列不受保护（多实例时）→ 演进为 CAS + 版本号
  - 冲突模式: 与"外部工具直写 pipeline.json"冲突——外部只读，写必须走编排层
```

### PD-C3 事件-状态分离（CQRS 味）：append-only 事件为事实源，快照/读模型为派生

```
Pattern Decision:
  - 模块: 全平台数据面（事件域 / 状态域 / 聚合读模型）
  - 选定模式: 事实源（事件流，不可变 append-only）→ 派生状态（pipeline.json / StageState / 读模型，可覆盖可重建）
  - 备选方案:
      A. 全量事件溯源（Event Sourcing：状态 100% 由事件重放）— 否决：
         Temporal 已提供 Event History + 断点续跑，编排层状态机天然是"快照 + 事件"混合；
         再叠一层事件溯源 = 双写领域事件，收益（审计/回放）已被 Temporal 历史 + JSONL 覆盖，纯增复杂度
      B. 状态为唯一事实源（无独立事件）— 否决：覆盖写/重生成会丢历史，N-02"执行记录不丢失"与 F-1202 回放不满足
  - 选择理由:
      · 单向依赖：事件 → 状态（重生成 pipeline.json 即"从引擎状态读 + 事件补全"）；状态可删可重建，事件不可删
      · 与 PD-S2/S3 自洽：事件 JSONL（事实）+ pipeline.json（快照）+ SQLite 读模型（查询投影），三层各司其职
      · 双写一致性用"事件先行 + 状态可重放"而非分布式事务（outbox 思想）——编排层同一动作内先写事件再更新状态/读模型
  - 满足的 QA: N-08 审计、N-04 可观测性、F-1202 回放、F-1203 节点级重跑
  - 受损的 QA: 双写一致性窗口（事件已写、状态未更 → 读旧状态）→ 读模型全量重建作为恢复手段
  - 冲突模式: 与"状态即事实"的简单模型冲突——本平台审计/回放是核心价值（Traceability），值得这层复杂度
```

---

## 三、数据流模式（Data Flow Patterns，2 个）

### PD-D1 门禁数据流：AC 冻结 → maps_to → 覆盖率 → gateReport 单向流 + 回流闭环

```
Pattern Decision:
  - 模块: 覆盖率门禁（用例计划完整度）
  - 选定模式: 单向数据流（不可变源 → 纯函数派生 → 物化结果）+ 回流闭环（信号驱动，不改源）
  - 备选方案:
      A. 各处就地计算覆盖率 — 否决：分子/分母口径在 N 处实现必然漂移（"执行通过冒充已覆盖"正是要防的），
         纯函数单点计算是口径唯一性的唯一保证
      B. 回流直接改 AC 基线 — 否决：回流只能驱动分子（补用例），分母不可变是门禁公信力底线（PD-S4）
  - 选择理由:
      · 纯函数 coverage = f(ac_baseline, reviewed_maps)：同输入必同输出 → 可单测、可重算、口径单一
      · 回流闭环（未覆盖 AC 清单 + AI 预生成用例草稿 → test-case 增量输入）是"红绿灯变待办列表"的数据侧实现
      · 回流带循环上限与例外审批（双签+过期+入审计，机制 9），防"补了又不够"死循环
  - 满足的 QA: N-04 可观测性、门禁可靠性（F-404 质量与完成分离）、N-08 审计
  - 受损的 QA: 回流引入异步性（下一轮用例生成依赖回流信号）→ 编排层需显式等待"回流已消费"再进入下轮
  - 冲突模式: 与"门禁结果人工手改"冲突——gateReport 由纯函数物化，人工只能走例外审批路径
```

```
数据流（单向 + 回流）：
ac-baseline(不可变源)
   │ L1 校验引用完整性（maps_to 的 AC ∈ 冻结清单）
   ▼
maps_to（唯一映射源，用例元信息头）
   │ 计划完整度纯函数（绑定 based_on.req_rev 防分母漂移）
   ▼
coverage.json → gateReport（并入 l1/l2 + decision）→ pipeline.json（status=blocked/failure 持久化）
   │
   ▼
聚合读模型（PD-D2）→ Dashboard
   ▲
   └── 回流：未覆盖 AC 清单 + AI 草稿 ──▶ test-case 增量输入（分母不可变，只驱动分子）
```

### PD-D2 跨项目聚合：独立聚合读模型（增量维护），不扫 100 份 pipeline.json

```
Pattern Decision:
  - 模块: 应用层查询（看板 / 报告 / 管理层视图 / 目标穿透 F-903 / F-1304）
  - 选定模式: 独立聚合读模型（SQLite 表，编排层同步增量写入）+ 全量重建恢复手段
  - 备选方案:
      A. 实时扫文件（现状思路）— 否决：O(N) 全量解析 × 每次看板刷新，几十上百项目时 P95 恶化（N-01）；
         且读与编排层写并发冲突（PD-C2 单写者被破坏）
      B. 事件驱动聚合（订阅事件流 → 聚合器更新读模型）— 更"正统"的 CQRS，但与"编排层重生成
         pipeline.json"双写冲突，且多一个聚合消费者（触发 PD-S2 的 E3）；V1 用"编排层同步写读模型"
         （同一写者、同一动作内），事件驱动聚合留作 V2 演进
  - 选择理由:
      · 编排层是唯一写者：pipeline.json 重生成 + 读模型更新在同一编排层动作内完成，天然一致（无跨系统事务）
      · 读模型全量重建 = 扫全部 pipeline.json 重灌，是兜底恢复手段（文件仍是权威，读模型永远可弃）
      · 读模型表结构固定（项目/阶段状态、产物元信息、门禁摘要、覆盖率摘要），匹配看板查询模式
  - 满足的 QA: N-01 性能（聚合查询走索引）、N-03 可扩展性（项目数增长不线性放大查询成本）、F-903 目标穿透
  - 受损的 QA: 读模型与文件事实源有极小滞后窗口（同一动作内写，窗口≈0；异常时靠重建兜底）
  - 冲突模式: 与"查询模式无限膨胀"冲突——若管理层视图需要多维自由分析 → 读模型不够，演进数仓/ClickHouse（假设 A4）
```

**建议表结构**（给 technology_architect 落地参考）：
- `project_snapshot(projectId, templateRef, stageId, status, mode, updatedAt)`
- `artifact_meta(artifactId, projectId, stageId, version, checksum, type, producedBy, uri)`
- `gate_summary(projectId, stageId, l1Passed, l2Passed, l3Score, decision, decidedBy, failureCode)`
- `ac_coverage_summary(projectId, acVersion, denominator, numerator, coverage, belowThreshold, unreviewedListRef)`

---

## 四、关键权衡汇总

| # | 权衡 | 我的取舍 | 一句话理由 |
|---|---|---|---|
| 1 | 文件即协议 vs 查询能力 | 文件保持事实源，查询走 SQLite 读模型（双写换查询） | 文件契约零破坏 + 单写者保证一致；不为查询牺牲审计/agent 兼容 |
| 2 | 简单性 vs 演进成本 | 首期零新组件（FS + JSONL + SQLite），演进条件量化（E1-E4） | 4M 事件/年量级 JSONL 扛得住，不为假设规模买单（与覆盖率"砍项"同源哲学） |
| 3 | 不可变 vs 可更新 | AC 基线/事件流不可变；产物/状态可覆盖（版本递增） | 事实不可变保审计，状态可覆盖服务当下，事件流衔接历史 |
| 4 | 单写者假设 | 贯穿所有一致性模式（编排层唯一写者） | 多实例部署时升级 CAS + 分布式锁 + Postgres，是唯一需要架构级重访的点 |
| 5 | 状态机快照 vs 事件溯源 | 快照 + 事件混合（CQRS 味），不做全量 ES | Temporal 已提供事件历史 + 断点续跑，事件溯源是重复建设 |

## 五、拿不准的假设（需团队/用户确认）

- **A1（最关键）部署形态与多实例**：首期是否单机/单实例部署？SQLite 单写者假设、本地 FS 产物存储都依赖它。若 Temporal worker 需多节点横向扩展（N-01 上百项目并行），则需 Postgres + 分布式锁 + 共享/对象存储，SQLite 方案作废。我倾向：内部平台单实例起步，Temporal 单机可承载；多实例是规模演进项。
- **A2 事件量分布**：年 4M+ 事件是均匀分布在项目间，还是集中在少数大项目？影响 PD-S2 分片粒度（我按 projectId 分片；若集中，单项目内需再按天分片）。当前无数据，需 SK-07 采集后验证。
- **A3 事件存储演进时机**：我建议"检索需求出现时"（E1）演进，但 F-1202 回放 / N-08 审计导出是否首期就要秒级检索 UI？若首期就要，JSONL 顺序扫可能不够，需提前评估阶段 1（Parquet/DuckDB）——这是"演进时机"里最可能被我低估的点。
- **A4 读模型边界**：看板/管理层视图（F-1304）查询模式是否稳定？若需要多维自由分析（按团队/目标/时间切片），SQLite 读模型表结构不够，需数仓/ClickHouse——需 quality_analyst 澄清 F-1304 的具体查询形态。
- **A5 SQLite vs Postgres 的团队偏好**：我推荐 SQLite（零运维 + 文件即协议哲学），但若团队已有 Postgres 运维能力且倾向"标准选型"，直接 Postgres 也成立（事件/状态/读模型三库分离不变）。此点与 technology_architect 的技术选型接口重叠，需一起定。
- **A6 产物存储抽象实现范围**：首期仅"接口抽象 + 本地 FS 实现"（不引 MinIO），MinIO 作为部署演进项——若团队判断多实例/多副本是首期需求，则此假设作废，需提前定 MinIO。

---

## 六、对后续轮次的输入

- 给 system_architect：ArtifactStore 接口 + SQLite 读模型表结构（PD-S1/PD-S3 落地）；观测事件归属 projectId 的分片约束（PD-S2）
- 给 technology_architect：SQLite（首期）/Postgres（演进）、事件查询层演进路径（Parquet/DuckDB → ClickHouse）的技术选型确认（A1/A5）
- 给 quality_analyst：读模型查询模式（A4）、门禁数据流口径（PD-D1 纯函数）的 QA 验证
- 给 risk_reviewer：单写者假设（A1）是最大架构级风险点；事件存储演进时机（A3）是次高风险点
