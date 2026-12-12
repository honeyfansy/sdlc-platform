# 系统架构设计报告 — ai-dlc-l2 v1

> 版本：v1 ｜ 来源：）
> 状态：**可作开发依据**
> 编号规范：本报告统一 **ADR-001~010 全局编号**（落实 Phase 6 FR-12"编号冲突修正"要求）与 **M-ORC-01~05 五语义模块编号**（ADR-002 定案）；风险统一 **FR-01~12** 编号。

---

## 1. 设计要点（1 页摘要）

### 1.1 系统定位

**一句话**：ai-dlc-l2 是一个**内部平台化部署的 Agentic DLC Level 2 阶段级 AI 集成平台**——自建编排层（SK-06）+ 外购可靠引擎（Temporal 编排底座 + 工具层执行体预设），把 AI 贯穿 准备→需求→架构→开发→测试→文档 六阶段 SDLC，人机阶段（前 3 段）由人主导、AI 驱动阶段（后 3 段）由平台调度 AI 并施加**质量门禁 + 人工把关 + 全程可追溯（Traceability）**。

### 1.2 关键约束（最重要的 4 条）

1. **执行引擎互补定案**：Temporal（可靠执行底座）+ 工具层**执行体预设**（一维，打包执行体类型+模型连接，首期=OpenHands+litellm，SDK v1.43.1 锁定；Claude Code/Codex 为可扩展预设）互补，编排层遵守 Workflows-as-Code 确定性红线（workflow 内禁 I/O/随机/真实时钟）、活动级 at-least-once 幂等（同 artifactId 覆盖写 + checksum）、显式 `REJECT_DUPLICATE` 防双跑、事件 Claim Check + ContinueAsNew（C-T-01 / ADR-001）。
2. **数据不出内网（N-07）**：全部组件自托管或云内网部署，数据面不落公网；LLM API 出网是唯一张力点（FR-09，实施前必须裁决）。
3. **流程 = 数据驱动（F-1000）**：流程定义是声明式 DAG（FlowTemplate），三层配置合并 + 版本化人审（F-1004）+ F-1005 校验，**任何模块不得硬编码流程逻辑、不得侧读配置库**（QC-03 / ADR-004）；v1 即 DAG 并行（）。
4. **门禁语义与执行语义分离（F-404 / QC-05）**：`GATE_BLOCKED` 是返回状态而非异常、不触发引擎自动重试；完成判定不信任 AI 自述（L1/L2 确定性 + 人工）。

### 1.3 关键决策速查表（12 条，按业务 / 系统 / 技术 / 数据四类）

| # | 类别 | 决策 | 选择 | 一句话理由 |
|---|------|------|------|-----------|
| 1 | 业务 | 平台形态 | 内部平台化，组织内一次性部署，团队注册即用 | 试点团队→全公司，多项目并行（几十上百量级） |
| 2 | 业务 | 人机分工 | 人机阶段（准备/需求/架构）人主导 + AI 驱动阶段（开发/测试/文档）AI 产出 | Level 2：人工缝合阶段衔接，AI 参与 40-60% 工作流 |
| 3 | 业务 | 测试环节 | 用例生成必做且与开发平行；测试准备可选（测试人员裁决）；用例 review 阻断式 | 结构性隔离避免猜接口返工；汇合点门禁（§2.1a） |
| 4 | 业务 | 正式审批流 | 首期不纳入（单级确认够用） | ，扩展期视需要 |
| 5 | 系统 | 引擎互补 | Temporal（编排底座）+ 工具层执行体预设（首期 OpenHands+litellm，一维选择） | ADR-001：可靠地基外购、agent 干活外购，两强项不冲突 |
| 6 | 系统 | 编排层拆分 | 5 语义模块（跑/拦·机器/拦·人/存/配），物理首期同进程 | ADR-002：编号一致性 + 变更隔离 + 团队分工边界 |
| 7 | 系统 | 状态机属主 | 状态转移唯一执行者 = M-ORC-01；门禁/人工/观测只出判定/决策/命令 | ADR-003：pipeline.json 单真相 + 审计原子 |
| 8 | 系统 | 配置分发 | 配置下发式：01 拉合并快照随 StageConfig 下发，02/03/边车不侧读 | ADR-004：一次执行一个配置版本、运行期零漂移 |
| 9 | 系统 | 门禁形态 | 责任链 L1→L2→L3 短路 + GATE_BLOCKED 非异常 | ADR-005：省 L3 成本、门禁/执行语义分离 |
| 10 | 技术 | 语言架构 | TS 编排层 + Python 边车（HTTP 接缝） | ADR-006：两半都有 PoC 证据（8/9 + 17/17 + 17/17），升级/故障域隔离 |
| 11 | 技术 | 框架 | 执行面纯 TS + Temporal worker（零框架），控制面 Fastify 独立进程 | ADR-007：确定性红线硬约束；控制面可独立扩容（**有争议：Fastify vs NestJS**） |
| 12 | 技术 | 契约 | JSON Schema 单一事实源 + TS/pydantic/L1 ajv 三端 CI 生成链 | ADR-008：双语言唯一交集，生成后 diff 非空即失败 |
| 13 | 技术 | 观测底座 | 保留 Langfuse v4 + 云化（OTLP 进 / v2 API 出） | ADR-010：自研替代 35-84 人日不划算，产品化层重叠度低 |
| 14 | 数据 | 存储选型 | 产物/AC→云 S3；读模型/事件/审计/配置/Temporal→RDS MySQL；Langfuse→RDS Postgres + ClickHouse + ElastiCache | ADR-009：云化定案替换本地 FS+SQLite；两类云数据库收敛 |
| 15 | 数据 | 一致性基线 | 每键唯一写者 + CAS v1 + GET_LOCK 兜底 | 部署决策 v1：多 worker 形态下状态唯一真源的结构保障 |

### 1.4 开放问题（速览，完整清单见 §8.3）

- **实施前最优先**：① N-07 边界裁决（LLM 出网 vs 私有化 LLM、云厂商、专线/VPN）；② LLM 模型层可插拔验证（litellm 网关 + DeepSeek 默认第一实例，全案唯一二开风险点）；③ "每键唯一写者"写者枚举表 + 锁/租约载体 + requestId 生成规则；④ traceId 跨进程传播契约定案（QC-02 唯一硬缺口）。
- **待产品确认**：配置变更只对新项目生效的存量项目治理策略；L3 shadow→block 升级达标标准。
- **暂缓项**：Langfuse 三岔路口（CH Cloud vs BYOC / E1 秒级回放 / eval 功能面）；正式审批流；项目级隔离（F-1104）。

### 1.5 配套文档索引

- 需求基线 → `需求文档-ai-dlc-l2打包项目-v1.md`
- 接缝契约（5 契约 + 数据驱动流程引擎）→ `接缝设计-编排层与引擎契约-v0.3.md`
- 引擎选型定案 → `ADR-001-执行引擎选型-Temporal与OpenHands.md`、`PoC对比汇总-引擎选型.md`
- 云化部署定案 → `部署架构决策-云化与高可用-v1.md`（本报告 §9 引用）
- 覆盖率门禁 → `覆盖率门禁-方案-v1.md`、`SK04-用例粒度档位设计-v1.md`

- 行为质量（BHS）→ `bhs-definition.md`、`脑暴报告-Agent行为质量监控与反馈闭环设计.md`
- 监控编排契约 → `脑暴报告-ai-dlc-l2-监控编排层契约设计.md`
- 演进路线 / 测试 / 部署 → 见 §10.2"配套文档索引"（部分条目标注"待补充"）

---

## 2. 系统上下文

### 2.1 业务上下文

- **服务的用户/角色**：试点团队（8 周试点跑通主链路）、全公司项目团队（推广期，多项目并行）、管理层与评审人（看进度/指标/做决策）、AI 优化者（日志分析/优化流程）。
- **核心业务目标**：把 AI 贯穿 准备→需求→架构→开发→测试→文档 六阶段 SDLC（Level 2 Phase-Level AI Integration）；质量门禁贯穿全流程；**Traceability（目标→项目→阶段→任务→产物）全链路可穿透、可审计**（Level 2 核心指标）；指标驱动自动优化闭环（反馈即数据，F-607）。
- **人机边界（本平台最重要的边界）**：人机阶段（准备/需求/架构）AI 不驱动、平台只做规范检查 + 门禁；AI 驱动阶段（开发/测试/文档）平台调度 AI 生成产物并施加门禁、人工把关、流转。**AI 驱动阶段上下文封闭（F-302）**：不查知识库、不检索外部资料，只消费阶段输入产物 + 规则配置（口径限 develop/code-review/test/document；人机阶段的需求/架构/测试策略起草允许只读检索，2026-12-12 裁决见 ADR-013 §7.1）。
- **默认流程形态**：六阶段默认模板（含 §2.1a 测试环节扩展：测试准备可选 / 用例生成必做且与开发平行 / 用例 review 阻断式）；平台首期即支持数据驱动流程引擎（F-1000），团队可从阶段库组装自定义流程。

### 2.2 技术上下文（外部系统依赖表）

| 外部系统 | 交互方式 | 依赖方向 | SLA/能力要求 | 鉴权方式 |
|---------|---------|---------|-------------|---------|
| Temporal（编排底座） | TS SDK / gRPC（Workflow/Activity/Signal/Update） | 被调（编排层注册执行） | 断点续跑、防双跑（REJECT_DUPLICATE）、零资源挂起；事件历史不可变 | 首期 VPC 子网 + 安全组网络隔离（mTLS 为加固项，A-SEC-2） |
| OpenHands（工具层执行体） | HTTP REST（`/v1/stages/run`、`/confirm`、`/health`）+ 进程内 SDK v1.43.1 | 被调（边车驱动 Conversation run） | agent 执行/沙箱/事件流/hooks/OTel；版本锁定 | 内网 HTTP（编排层↔边车同 VPC，TLS 待 infra 定，A-SEC-3） |
| Langfuse v4（观测/eval 底座） | OTLP ingest（`/api/public/otel/v1/traces` + 版本 4 头）+ v2 API 查询 | 上报 + 查询 | trace 秒级可见（PoC 实证）；207/errors 必须解析；v1 读 API 弃用（Cloud 2026-11-16） | Basic auth（pk:sk，env 注入）；UI 登录 NextAuth |
| DeepSeek / LLM API | OpenAI 兼容 `base_url + key + model`（wire 上裸 `model=deepseek-chat`） | 调用（NAT 出公网） | tool calling 兼容 / 长对话截断 / 并发限流 / 单位成本 **均未实测（FR-03）** | Bearer API key（env 注入） |
| RDS MySQL 8.0 | SQL（Temporal 分库 + 自研业务库） | 被调 | Multi-AZ + PITR；Temporal history 写密集按 IOPS 规划 | 云托管 + 内网安全组 |
| RDS PostgreSQL / Aurora | SQL（Langfuse 主库，schema.prisma 硬编码 postgresql） | 被调 | Multi-AZ + PITR | 云托管 + 内网安全组 |
| ClickHouse Cloud / Altinity BYOC | 分析查询（Langfuse 事件面，v4 ≥25.12） | 被调 | 云托管多副本 / BYOC keeper×3；N-07 决定选型（FR-09） | 云托管凭据 |
| ElastiCache Redis（≥7） | 队列（Langfuse worker 消费） | 被调 | maxmemory-policy=noeviction；AOF 持久化 | 云托管凭据 |
| 云 S3 | S3 API（产物/AC 基线/pipeline.json/L3 evidence/观测事件 JSONL/Langfuse 事件） | 读写（VPC Endpoint，不走公网） | 11 个 9 持久性 + 版本化 + 生命周期 + 跨区复制（容灾锚点） | IAM/凭据（env 注入） |
| 企业内网（用户/评审/管理层） | HTTPS（专线 Direct Connect 或 IPSec VPN / PrivateLink） | 被调 | 数据不出内网边界（N-07 网络实现面） | 首期简易账号 + 角色（V-SEC-01，SSO 预留） |

### 2.3 约束上下文

- **技术约束（C-T-01~06，Phase 1 技术架构师卡片）**：
  - C-T-01 Temporal 底座四条硬约束（workflow 确定性 / 活动级 at-least-once 幂等 / 显式 REJECT_DUPLICATE / 事件历史 Claim Check + ContinueAsNew）；
  - C-T-02 OpenHands SDK v1.43.1 版本锁定，自研 OpenHandsAdapter，确定性 conversation_id = uuid5(projectId/stageId/goalRef)，事件 ID 必须 UUID/hex；
  - C-T-03 Langfuse v4 观测底座，trace 接入**只走 OTLP**（events_only 拒绝 legacy ingestion），207 响应体 errors 必须解析，数据消费统一 v2 API；
  - C-T-04 编排层主语言**已由 ADR-006 定案 TS**（Phase 1 时为最大开放项）；契约以语言无关 JSON Schema 固化；
  - C-T-05 数据驱动流程引擎（F-1000）= 声明式 DAG 解释执行 + 版本化人审；v1 即 DAG 并行；
  - C-T-06 纯 OSI 开源路线 + 数据不出内网（N-07）→ 全部组件自托管/云内网部署。
- **横切约束（C-X-01~04）**：安全基线（低信任预设 F-1101 / 写边界收窄 F-1102 / PreToolUse deny 优先 / 提示词模板版本化）；可观测性统一 OTLP → Langfuse v4 span 树 + 事件 Claim Check；契约与 API 规范（单一数据契约 pipeline.json / 契约版本化 contractVersion / 门禁与执行语义分离 / 证据链 F-405）；认证鉴权与审计（Langfuse Basic auth / 人工把关按角色路由 / 决策入审计链 N-08 / 项目隔离首期开放预留多租户扩展点）。
- **需求级约束（N-01~N-08）**：性能（几十上百项目并行、P95 接口延迟）、可靠性（断点续跑、执行记录不丢失、任务防双跑）、可扩展性（hook/插件挂载点）、可观测性（结构化导出）、安全（低信任预设、最小可见）、成本（token 记录与归因、单任务硬阈值暂停）、合规（数据不出内网）、审计（审批动作入链）。
- **组织/时间约束**：SK-01~SK-07 分工（编排层 SK-06 / 监控 SK-07 由李国鸿负责，架构 SK-02 张维新、开发 SK-03 何仕仟、测试 SK-04 邓伟文，SK-01/SK-05 待定）；试点 8 周；首期范围见需求文档 §2.4。
- **说明**：Phase 1 系统/领域架构师输出的 C-SYS-01~06 / C-INT-01~03 约束卡片不在本次组装输入清单内，其结论性内容已通过 Phase 2~5 产出（模块分解、依赖关系、ADR）体现，本报告以可考证的 C-T/C-X/N-* 约束为准。

---

## 3. 架构驱动

### 3.1 Top 质量属性场景（8 个，按优先级）

> 下表按 Top3 主题（可靠性 → 可观测性/Traceability → 可配置性）+ 需求 N-01~N-08 整理。

| 优先级 | 场景 | 刺激 | 来源 | 环境 | 响应 | 响应度量 |
|:---:|------|------|------|------|------|---------|
| 1 | **QA-S01 断点续跑**（可靠性 Top1） | worker/进程崩溃（kill -9、server 重启） | 系统/时间 | 执行中任意阶段 | 从断点恢复，不重复不丢步；OpenHands run 级由编排层读 pipeline.json 恢复 | PoC 实证：Temporal worker/server 双场景、边车 kill -9 事件 6→6 不丢（100%） |
| 2 | **QA-S02 防双跑**（可靠性） | 同一任务/阶段被重复触发 | 系统/用户 | 多项目并行、重试、重复点击 | 拒绝二次执行，返回原 handle | REJECT_DUPLICATE + 状态守卫 + 锁/租约三层，拦截率 100%（PoC 实证） |
| 3 | **QA-S03 活动级幂等**（可靠性） | 在途活动中断导致活动重跑（at-least-once） | 系统 | 任意阶段执行 | 同 artifactId 覆盖写 + checksum：内容一致不重写、变化则版本递增 | 重放写收敛到同一结果（checksum 幂等） |
| 4 | **QA-S04 门禁不误重试**（可靠性/门禁） | 产物不合格触发门禁打回 | 系统 | L1/L2/L3 判定 | GATE_BLOCKED 作为返回状态，不触发引擎自动重试；打回走显式 retry-stage / request-changes | 打回重试由人/信号驱动；引擎自动重试仅用于 FAILED（PoC 实证） |
| 5 | **QA-S05 Traceability 链路贯穿**（可观测 Top2） | 任意跨模块/跨进程操作（阶段流转、审批、产物消费） | 用户/系统 | 双进程（Fastify↔worker↔边车）多存储 | traceId 贯穿全部边界 + 产物血缘（based_on/producedBy/version）+ 目标穿透 | QC-02：当前**部分达标**（FR-04 硬缺口），traceId 传播契约进 schema 后转"达标（有条件）" |
| 6 | **QA-S06 观测数据不丢**（可观测） | 任意阶段/门禁/人工/工具调用事件 | 系统 | 三载体（JSONL / Langfuse / 审计表） | 事件 Claim Check + 计数权威源核对 + 无数据显式建模（NO_DATA ≠ 通过） | QC-06：当前**部分达标**（FR-05/07/08），核对任务定案后转"达标（有条件）" |
| 7 | **QA-S07 流程可配置**（可配置 Top3） | 团队组装/修改流程、门禁、提示词 | 用户 | 多层团队并行使用 | 流程行为全配置化；变更走 F-1004 版本化人审；已运行项目零漂移 | 配置变更只对新项目生效（已标注产品确认）；F-1005 校验不过不允许发布 |
| 8 | **QA-S08 多项目并行与接口性能**（性能/可扩展） | 几十上百项目并行 + DAG 并行阶段 | 用户/系统 | 推广期 | 看板/接口 P95 达标；边车水平扩展支撑并发 | 读模型索引查询替代扫 100 份 pipeline.json；P95 延迟达标（待压测，FR-10） |

### 3.2 约束条件（汇总表）

| # | 约束 | 类型 | 来源 |
|---|------|------|------|
| 1 | 执行引擎互补定案：Temporal + OpenHands（版本锁定），编排层遵守确定性红线 | 技术 | ADR-001 / C-T-01/02 |
| 2 | Langfuse v4 观测底座，trace 接入只走 OTLP，207 必须解析，消费统一 v2 API | 技术 | C-T-03 |
| 3 | 编排层主语言 = TS（ADR-006 定案）；契约以语言无关 JSON Schema 固化 | 技术 | C-T-04 / ADR-006 |
| 4 | 数据驱动流程引擎（F-1000）：声明式 DAG 解释执行 + 版本化人审；v1 即 DAG 并行 | 技术 | C-T-05 /  |
| 5 | 纯 OSI 开源路线 + 数据不出内网（N-07）→ 全部自托管/云内网 | 技术/合规 | C-T-06 / N-07 |
| 6 | 上下文封闭（F-302）：AI 阶段不检索知识库/外部资料，注入面收窄到"产物 + 配置" | 业务/安全 | C-X-01 / F-302 |
| 7 | 门禁语义与执行语义分离（F-404）：GATE_BLOCKED 非异常不触发自动重试；完成判定非 AI | 系统 | C-X-03 / QC-05 / ADR-005 |
| 8 | 状态唯一真源：pipeline.json 由编排层每次流转重生成，单一数据契约；状态转移唯一执行者 = 01 | 系统 | C-X-03 / ADR-003 |
| 9 | 配置引擎唯一入口：01/05 双授权点，02/03/边车不侧读配置库；门禁只严不松（F-1002） | 系统 | QC-03 / ADR-004 |
| 10 | 云化部署定案：两类云数据库（RDS MySQL + RDS Postgres）+ 三个托管中间件 + S3，自托管只剩无状态容器 | 技术/部署 | 部署架构决策 v1 / ADR-009 |
| 11 | 组织：SK-01~SK-07 分工；试点 8 周；首期范围 = 六阶段主链路 + 数据驱动流程引擎 + 门禁 + HITL + 监控 + 成本闭环 + 知识库写回 + 看板 + 目标穿透 + 执行记录 + 安全基线 | 组织 | 需求文档 §2.4 / CLAUDE.md |

---

## 4. 系统分解

### 4.1 模块/服务划分（9 模块 = 5 编排层 + 2 应用层 + 1 工具层 + 1 横切）

> 编号口径：**M-ORC-01~05 五语义模块**（ADR-002 定案，修复 Phase 3 编号混用缺陷）；物理部署首期同进程（S-A9，"5 语义 / 3 物理"双轨，仓库层按 5 语义包落地待确认，FR-11）。

| 模块 | 层 | 职责 | 依赖 | 关键 QA | 不做什么 |
|------|-----|------|------|---------|---------|
| **M-ORC-01 流程引擎核心（跑）** ★SK-06 | 编排层 | FlowTemplate DAG 解释执行、阶段调度、显式状态机（7 态 + prevStatus）、pipeline.json 重生成、可靠执行（续跑/防双跑/重试，Temporal 托管） | →02（门禁/HITL 回调）、→03（StageState/产物/配置）、→04（产物读写）、→05（唯一拉取配置）、→M-TOOL-01（executeStage）、→M-XCUT-01（埋点） | 可靠性（续跑/防双跑/不丢步）、可扩展性（几十上百项目并行） | 不做门禁判定（委托 02）、不存产物内容（Claim Check 委托 04）、不直接驱动 agent（委托 M-TOOL-01） |
| **M-ORC-02 门禁编排（拦·机器）** | 编排层 | 门禁责任链 L1→L2→L3 短路编排、evidenceRef 证据链（F-405）、门禁元指标（F-406）、based_on 漂移阻断 | ←01（挂载点 A/B 回调）、→04（failure/evidence 持久化）、→M-TOOL-01（hook/轮询上限配置）、→M-XCUT-01（门禁事件） | 可靠性（GATE_BLOCKED 语义正确）、可配置性（规则可插拔）、可观测性（决策可审计） | 不决定"何时执行阶段"（委托 01）、不做 L3 评估模型本体 |
| **M-ORC-03 人工把关编排（拦·人）** | 编排层 | 阶段级 humanGate（Temporal Signal/Update 零资源挂起）、决策命令封装（approve/reject/request-changes + comment）、按角色路由（F-504）、决策入审计信息随命令携带 | ←01（挂起/审批回调）、→04（拒绝信息持久化）、→M-XCUT-01（人工事件） | 可靠性（决策不丢、审批↔状态机同步确认）、审计（决策入链） | 不持有/不写入 StageState（只出决策解释，ADR-003） |
| **M-ORC-04 产物契约库（存）** | 编排层 | Claim Check（ArtifactRef 引用/内容分离）、不可变版本化存储 + checksum、血缘元数据（based_on/producedBy/version）、幂等覆盖写、孤儿/缺失检测、知识库写回归档（F-802/804） | 外部存储（云 S3）、←01（被写入）、→M-XCUT-01（变更记录） | Traceability（血缘全链）、一致性（幂等覆盖写）、可靠性（内容完整性） | 不解释执行流程（委托 01）、不校验产物质量（委托 02） |
| **M-ORC-05 配置管理（配）** | 编排层 | 配置即数据（FlowTemplate 版本行）、三层合并（project>team>global，门禁只严不松 F-1002）、实例快照锁定（F-1004）、F-1005 校验、阶段库（F-1000a，9 预置阶段）、门禁规则库、提示词模板库（F-1003） | 存储（RDS MySQL 版本行）、←01（唯一拉取者） | 可配置性（Top3）、可靠性（校验防坏/版本锁定） | 不解释执行流程（委托 01）、不校验产物质量（委托 02） |
| **M-APP-01 运营工作台（读）** | 应用层 | 项目看板（F-1301）、指标报告（F-1302/BHS/成本）、目标穿透（F-903/1303）、成本看板（F-701~704 展示面）、审批待办聚合（F-1206 仅展示） | →03（pipeline.json 只读）、→M-XCUT-01（指标查询）、→02（待办状态展示） | 可观测性/Traceability（数据可见）、性能（P95） | 不写任何状态、不发审批动作、不算指标 |
| **M-APP-02 把关与产物控制台（写）** | 应用层 | 审批台（F-501~507）、产物浏览（F-103）、执行回放与分支对比（F-1202/1204）、节点级重跑入口（F-1203）、待办聚合队列（F-1206） | →02（审批 Update）、→04（产物查询）、→01（重跑 Signal）、→M-XCUT-01（回放数据） | 可靠性（决策不丢）、审计（动作入链） | 不直接操作引擎状态、不计算指标、审批不过边车（S-A5） |
| **M-TOOL-01 执行体接入（执行体预设）** | 工具层 | **执行体预设**（一维，打包"执行体类型 + 模型连接"，用名称区分，如 `openhands-litellm`/`claude-code-litellm`/`codex-原生`，用户选预设即可）；首期预设 = OpenHands + litellm 网关（= Python 边车，`/v1/stages/run`/`confirm`/`health`，确定性 conversation_id = uuid5，hooks 门禁挂载，ConfirmationPolicy 动作级确认，OTel 直出 Langfuse）；StageHandler 双适配器：Temporal Adapter + 各执行体 Adapter（Claude Code/Codex 为可扩展预设，需补接缝验证 #2/#4/#5） | ←01（Activity 内 HTTP）、→各执行体（OpenHands SDK / Claude Code CLI / Codex CLI，进程内或 HTTP）、→litellm 网关（模型连接）、→Temporal（SDK/gRPC） | 可靠性（故障域隔离）、可扩展性（无状态水平扩展 + 预设可增） | 不感知六阶段、不决定流程语义、零 fork 零二开；模型连接统一走 litellm 网关（自建受控网关，N-07 受控出网形态） |
| **M-XCUT-01 观测监控与安全（横切）** | 横切 | 观测三层（span 树 + 事件 Claim Check + OTLP→Langfuse）、SK-07 监控（BHS evaluator / 单任务级熔断 F-603 / 卡死检测 F-605 / 无数据显式建模 F-606）、成本治理（F-701~704）、审计与安全（N-08 / 低信任预设 / 写边界收窄） | Langfuse（外部）、外部存储（trace JSONL / evidence）、→01（**唯一反向控制**：熔断/成本暂停经状态守卫） | 可观测性/Traceability（Top2）、安全 | 不改变流程语义（只观测 + 建议/暂停）、不做 LLM 评估本体 |

### 4.2 模块契约概要

> 接口全量清单见 §6.1 逻辑视图（I-01~I-30）；下表为模块级契约概要（暴露接口 / 通信方式 / anti-scope）。

| 模块 | 暴露的主要接口/服务 | 通信方式 | 不负责的内容（anti-scope） |
|------|--------------------|---------|--------------------------|
| M-ORC-01 | `FlowTemplateInterpreter.plan`、`StageScheduler.schedule`、`StageStateMachine.transit`（I-03，状态转移唯一执行者）、`executeStage`（I-04）、`PipelineRegenerator.regenerate`（I-05）、`handleDecision`（Update，I-06）、`handleRetrySignal`（Signal，I-07）、`startWorkflow`（REJECT_DUPLICATE，I-08）、`applyPauseCommand`（I-09） | 同进程同步（解释器/状态机/重生成）；Temporal SDK/gRPC（Workflow/Activity/Update/Signal）；HTTP（Activity 内调边车） | 门禁判定、产物内容存储、直接驱动 agent、配置源侧读 |
| M-ORC-02 | `GateChain.run`（I-10，责任链）、`L3Evaluator.invoke`（I-11，shadow 默认）、`driftCheck`（I-13，L2/编排层阻断） | 同进程（挂载点 A 内联 L1/L2）；编排层回调（挂载点 B，L3）；OTLP（门禁事件上报） | 阶段调度、L3 评估模型本体、状态转移执行 |
| M-ORC-03 | `HITLOrchestrator.requestHumanGate`（I-12）、决策命令收发（HumanGateDecision） | Temporal Signal/Update 异步挂起（零资源可数天）；pipeline.json 记 needs-review + prevStatus | StageState 写入、状态恢复语义实现（归 01） |
| M-ORC-04 | `ArtifactStore.put/resolve/head/delete`（I-14/15，Claim Check + 版本递增 + checksum） | 存储客户端（云 S3，同键 PUT 幂等） | 内容质量校验、流程语义 |
| M-ORC-05 | `ConfigService.mergeAndLock`（I-16）、`validate`（I-17，F-1005）、`publish`（I-18，F-1004）、`resolveStageConfig`（I-19） | 同进程同步（01 拉取下发）；HTTP（配置控制台 UI = 跨层垂直切片，I-28） | 配置解释执行、运行时读取（除 01） |
| M-APP-01 | `GET /api/v1/projects/{id}/pipeline`（I-23）、`GET /api/v1/metrics/bhs\|cost\|health`（I-24） | HTTP 同步 + 轮询/推送（首期轮询，SSE/WebSocket 为优化项） | 状态写入、审批动作、指标计算 |
| M-APP-02 | `POST /api/v1/stages/{id}/decisions`（I-25，→ Temporal Update 同步确认）、`POST /api/v1/stages/{id}/retry`（I-26，→ Signal 异步）、`GET /api/v1/artifacts/{id}`（I-27） | HTTP → 编排层 API（BFF 聚合）→ Temporal | 直连引擎/边车、绕过审计链 |
| M-TOOL-01 | `POST /v1/stages/run`（I-20）、`POST /v1/stages/{id}/confirm`（I-21）、`GET /v1/health`（I-22，含 modelTemplate 断言） | HTTP REST（Activity 内同步）；契约 = 语言无关 JSON + contractVersion（P-T-02/ADR-008） | 六阶段语义、防双跑自建（归编排层，不得落边车进程内）、配置侧读 |
| M-XCUT-01 | `emitTraceEvent`（I-29，span 树 + OTLP 异步）、`issuePauseCommand`（I-30，→ 01 状态守卫） | OTLP 异步旁路（/api/public/otel/v1/traces + 版本 4 头 + 207 解析）；同进程（唯一反向控制 pause/resume） | 直接修改流程状态、LLM 评估本体 |

### 4.3 层次结构

| 层 | 包含模块 | 层职责 | 层间通信方式 |
|----|---------|--------|-------------|
| **应用层（体验面）** | M-APP-01、M-APP-02（+ M-ORC-05 配置控制台 UI 面，跨层垂直切片 S-A3） | 面向使用方的业务场景抽象：看进度/做决策（读）、操作执行现场/配置流程（写） | **HTTP（REST/JSON）** → 编排层 API：查询走只读 API + pipeline.json（单一数据契约）；写只有两类窄入口（审批 Update / 重跑 Signal）。**不直连引擎**（BFF + CQRS 读侧，PD-06） |
| **编排层（控制面）** | M-ORC-01/02/03/04/05（SK-06 自研核心） | 流程定义解释执行、阶段调度、质量/人工把关、产物与配置管理；可靠执行由 Temporal 托管 | 内部 = **同进程调用**（5 语义模块，单向无环 01→02→03，01/03→04，02/03 不侧读 05）；对 Temporal = SDK/gRPC；对工具层 = HTTP（Activity 内调边车） |
| **工具层（能力面）** | M-TOOL-01（执行体预设：打包"执行体类型 + 模型连接"一维选择，如 openhands-litellm / claude-code-litellm / codex-原生；首期预设=OpenHands+litellm，Claude Code/Codex 为可扩展预设） | agent 执行、沙箱、事件流、hooks 门禁、动作级确认；模型连接统一走自建 litellm 网关（受控出网） | 接收编排层 HTTP（`/v1/stages/run`）；进程内嵌 SDK 或 CLI 子进程；agent 内部 span 经 OTel 直出 Langfuse |
| **横切（旁挂）** | M-XCUT-01（+ Langfuse 外部） | 观测/监控/成本/审计/安全，竖条旁挂观测三层 | OTLP 接收三层埋点；对编排层有**唯一反向控制**（熔断/成本暂停，经 M-ORC-01 状态守卫，D16 收敛为 pause/resume 命令） |

**层间通信基调**：① 应用层→编排层 = HTTP，查询全走只读 API/pipeline.json，写仅两类窄入口（审批 Update 同步确认、重跑 Signal 异步，**均不过边车**）；② 编排层→工具层 = HTTP REST（Temporal Activity 内调用 Python 边车），边车无状态化可水平扩展（projectId 分片）；③ 编排层内部 = 同进程调用（逻辑边界先于物理边界，S-A9）。

---

## 5. 核心协作流程（3 场景）

> 过程视图全量时序见 §6.2；本节为覆盖最多模块的 3 条核心主线（Phase 7 Step 3 抽取）。约定：`[同步]` = 请求-响应等待；`[异步]` = 不阻塞等待（Temporal 持久化调度 / Signal / OTLP 旁路 / 人审等待）；`[异步挂起]` = 零资源等待可数天。

### 5.1 场景 A：实例化执行（项目创建 → 模板锁定 → DAG 调度 → 边车执行 → 产物落库）

覆盖模块：M-APP/配置台 → M-ORC-05 → M-ORC-01 → M-ORC-04 → M-TOOL-01 → M-XCUT-01（Temporal 全程承载可靠执行）。

```
① [同步 HTTP]  配置控制台（M-ORC-05 表现面）创建项目 → ConfigService.createProject
② [同步]       mergeAndLock：三层配置合并（project>team>global；门禁只严不松 F-1002）
               → 生成项目实例配置快照，锁定 templateRef{id, version}（F-1004，运行期零漂移）
③ [同步]       M-ORC-01 FlowTemplateInterpreter.plan(快照)：拓扑排序 → ExecutionPlan
               （readiness 门 / waitFor all|any / 可选阶段裁决；纯计算保确定性 R-TECH-02）
④ [异步持久化] startWorkflow({namespace}:{projectId}, REJECT_DUPLICATE) → 二次触发抛
               WorkflowExecutionAlreadyStartedError → 返回原 handle（防双跑）
⑤ [异步]       StageScheduler 按拓扑序取就绪阶段（readiness 门 = 上游产物齐备）→ 调度
⑥ [同步 HTTP]  executeStage(StageContext, StageConfig) → POST /v1/stages/run（边车）
               —— StageContext 带 traceId + stageInputs(ArtifactRef[]，不传内容)
⑦ [同步]       边车 OpenHandsAdapter：一次 Conversation run
               —— conversation_id = uuid5(projectId/stageId/goalRef)（幂等/续跑锚点，PoC 实测）
               —— agent 内部 span 经 OTel 直出 Langfuse（旁路，不阻塞）
⑧ [同步返回]   StageResult{status:'SUCCESS', artifacts: ArtifactRef[], metrics:{tokens,durationMs}}
⑨ [同步]       StageStateMachine.transit(dev, complete)：in-progress → done（状态转移唯一执行者 = 01）
⑩ [同步]       ArtifactStore.put：内容落 S3（checksum 校验）——内容一致（幂等重放）不重写 /
               内容变化 → version+1 并更新 checksum（活动级 at-least-once 配套）→ 状态只存 ArtifactRef
⑪ [同步]       PipelineRegenerator.regenerate()：重生成 pipeline.json（对外唯一数据契约，C-X-03）
⑫ [异步旁路]   TraceEvent 埋点：stage-start/end span（parentSpanId 组织层级）+ TraceSummary 计数入状态
⑬ [循环]       调度器继续：test-case（dependsOn req+arch+{test-prep, waitFor:'any', optional:true}）
               与 dev 并行轨 → test 汇合点（waitFor:'all'，dev+test-case 齐备才触发）→ ... → doc 终点
```

**异常路径**：边车执行失败/超时 → `StageResult.status='FAILED'` → Temporal 活动级 at-least-once 自动重试（幂等约定保证不重复产出，⑩ checksum 兜底）；与 `GATE_BLOCKED`（不重试）语义严格分离（QC-05）。Worker/进程重启 → Temporal durable execution 断点续跑（原生）；OpenHands run 级由编排层读 pipeline.json → 跳过 done → 从断点继续。已 done 阶段被重复触发 → 状态守卫拒绝 + REJECT_DUPLICATE（三层防双跑）。

### 5.2 场景 B：门禁 + 人工把关（产物生成 → L1/L2 检查 → L3 shadow → 打回/放行 → Signal 挂起 → Update 审批）

覆盖模块：M-ORC-01 → M-ORC-02 → M-ORC-03 → M-ORC-04 → M-APP-02 → M-XCUT-01（三类状态严格分离：`GATE_BLOCKED` 门禁打回 / `FAILED` 执行失败可自动重试 / `NEEDS_REVIEW` 人工挂起）。

```
门禁子流程（机器闸）：
① [同步·挂载点 A] dev 执行单元内：L1 检查（JSON Schema 校验，含 based_on 缺字段 = L1 打回、
                   metaHeader contractVersion 兼容）
② [同步·挂载点 A] L2 规则检查（含 based_on 漂移检测：发现 stale 不允许进入测试，L2/编排层阻断）
                   → 不过 → StageResult.status='GATE_BLOCKED'，decidedBy='l1'|'l2'（短路，不再跑 L3）
③ [同步·挂载点 B] L1/L2 通过 → 阶段完成后、流转前编排层回调 GateChain.run 至 L3
④ [异步·慢]       L3Evaluator.invoke(evaluatorRef, 产物 + based_on 版本快照)
                   → 评估结果 + evidenceRef（LLM 原始推理/ruleOverrides）写外部存储（F-405，Claim Check）
⑤ [同步]          GateReport 聚合：decision='pass'|'flag'|'block'，decidedBy 明确（GateReport 唯一汇聚点）
⑥ [异步]          shadow 模式：decision≤flag 不阻断流转 → 看板标红 + 入监控（F-406 元指标积累）；
                   block 模式：decision='block' 打回 → retry-stage 信号 → 版本递增重执行（attempts+1，
                   StageState.failure.reason 持久化供 AI 消费改进，F-403）—— GATE_BLOCKED 不触发引擎自动重试

人工把关子流程（人闸）：
⑦ [异步挂起]      编排层回调 humanGate：HITLOrchestrator.requestHumanGate({stageId, artifactId,
                   reviewerRoles, reason, blocking, timeoutPolicy})
                   → Temporal Signal/Update 零资源挂起（可数天，F-505）；pipeline.json 记
                   StageState.status='needs-review' + prevStatus（契约#4 修订1）
⑧ [异步]          Dashboard 轮询/推送读到 needs-review → 审批待办聚合到 M-APP-02（F-1206 按紧急度排序）
⑨ [同步 HTTP → Update] 评审人提交 HumanGateDecision{decision, reviewer, comment, timestamp}
                   → POST /api/v1/stages/{id}/decisions → 编排层 API → Temporal Update
                   （请求-响应同步确认，治"点了批准流程不动"的 needs-review 卡死 bug）
⑩ [同步确认]     Update handler 执行状态转移（状态机属主 = M-ORC-01，ADR-003）：
                   approve → 恢复 prevStatus 完成态（done）→ 流转下一阶段；
                   request-changes/reject → 打回循环 → in-progress 重执行（版本递增 +
                   attempts+1，下次 AI 提示词携带上次 failure.reason）→ 再入 needs-review
⑪ [同步]         决策入审计链（N-08：actor/决定/理由/时间戳，01 Update handler 内同动作原子）；comment 反馈即数据（F-607）
⑫ [异步]         blocking 语义：dev→test 人工验证默认宽松（blocking:false，仅标记异常不阻断流转）；
                   用例 review 默认阻断（blocking:true，打回循环）（）
```

**关键语义**：双层把关——阶段级 humanGate = 编排层回调（主路径 ⑦~⑩）；引擎级 ConfirmationPolicy = 动作级确认（边车侧 I-21，危险动作即时确认）。审批入口不过边车。

### 5.3 场景 C：观测流（阶段事件 → OTLP → Langfuse → BHS evaluator → 监控告警）

覆盖模块：M-ORC-01/02/03（埋点）→ M-TOOL-01（agent span）→ M-XCUT-01 → Langfuse（外部）→ 应用层（指标展示）。

```
① [异步旁路]   编排层各模块埋点 TraceEvent（阶段切换/门禁/人工/工具调用）
               → span 树：trace（根）→ stage span → gate/human-gate span（→ tool-call），parentSpanId 组织
               （V-OBS-01：stage-start/end 合并为一个 span；埋点归属表 V-OBS-02）
② [异步]       TraceSummary{eventCounts, traceStoreRef} 入 StageState（观测事件 Claim Check，防事件历史膨胀）
               → 全量事件落外部存储（JSONL 事实文件，S3）
③ [异步批量]   OTLP exporter → Langfuse /api/public/otel/v1/traces（x-langfuse-ingestion-version: 4 头）
               → 必须解析 207 响应体 errors（假成功 bug 防护，poc-langfuse 实证）
④ [异步]       边车 agent 内部 span（OpenHands 原生 OTel/Laminar）同样 OTLP 直出 Langfuse
⑤ [异步]       Langfuse BHS evaluator（F-602）：按 stage span 生命周期 + gate/human-gate 子事件消费
               → BHS = 100 − (Rf×15 + Rb×20 + Rh×30 + S×5 + T×2)（7 裸事件）
⑥ [异步]       M-XCUT-01 监控：单任务级熔断（F-603：失败率≥阈值自动暂停+通知）、卡死检测（F-605：
               语义静默）、成本软阈值提醒 + 单任务硬阈值自动暂停（F-704）、无数据显式建模（F-606：NO_DATA≠通过）
⑦ [同步命令→异步生效] 干预：issuePauseCommand(pauseReq) → M-ORC-01 状态守卫执行（唯一反向控制 D16；
               不绕过状态机属主 QC-01/QC-06）→ 阶段挂起/恢复，干预动作本身入审计
⑧ [同步 HTTP]  M-APP-01 queryMetrics（BHS/成本/健康度）→ 看板展示（F-1302 / F-701~704）
⑨ [异步]       执行回放/审计（F-1202）：trace JSONL / Langfuse v2 API 按需加载；事件计数与全量存储
               核对不一致必须告警（QC-06；计数权威源 = JSONL 事实文件，V-OBS-03）
```

**标注**：观测流全程旁路（①~⑥ 不阻塞主流程、不改变流程语义）；唯一例外是干预动作（⑦），收敛为命令且必须经 01 状态守卫——这是"旁挂只读 × 收敛控制"权衡（T-06/PD-08）的过程视图表达。

---

## 6. 架构视图

### 6.1 逻辑视图

**分层结构（3 层 + 横切）**：

```
┌────────────────────────── 应用层（体验面：只读 + 窄写） ──────────────────────────┐
│  M-APP-01 运营工作台（读）     M-APP-02 把关与产物控制台（写）                      │
│  + M-ORC-05 配置控制台 UI（跨层垂直切片表现面，S-A3）                              │
└───────┬──────────────────────────────┬──────────────────────────────────────────┘
        │ HTTP（REST/JSON）：查询走只读 API / pipeline.json；写只有两类窄入口        │
        ▼                              ▼                                            │
┌────────────────────────── 编排层（控制面：同进程调用，单向无环） ──────────────────┐
│  M-ORC-01 流程引擎核心（跑） ──▶ M-ORC-02 门禁编排（拦·机器） ──▶ M-ORC-03 人工把关（拦·人）│
│  · FlowTemplate 解释器（DAG）   · 门禁责任链 L1→L2→L3         · HITL（Signal/Update 挂起）│
│  · 阶段调度器 / 状态机 / pipeline 重生成   · evidenceRef 证据链  · 决策命令封装          │
│  · Temporal Workflows-as-Code（可靠底座）                                          │
│  M-ORC-04 产物契约库（存：Claim Check + 版本化血缘）  M-ORC-05 配置管理（配：三层合并+快照锁定）│
└───────┬──────────────────────────────────────────────────────────────────────────┘
        │ HTTP（Activity 内，POST /v1/stages/run）
        ▼
┌────────────────────────── 工具层（能力面：无状态边车） ───────────────────────────┐
│  M-TOOL-01 执行体接入：OpenHands Adapter = Python 边车（uuid5 锚点/事件流/hooks）  │
│  + Temporal Adapter（workflow/activity 注册）                                     │
│  + 外部 agent（OpenHands v1.43.1 锁定，Claude Code/Codex 预留）                   │
└───────────────────────────────────────────────────────────────────────────────────┘

横切：M-XCUT-01 观测监控与安全 - - OTLP（预留：默认关闭，可选接入） - -▶ Langfuse v4（外部）
      唯一反向控制：pause/resume 命令 ──▶ M-ORC-01 状态守卫（D16）
```

**两个"单真相" + 一个绑定**：
- **设计时单真相 = `FlowTemplate`**（M-ORC-05 配置库，版本化 draft→in-review→active→superseded）：图模型 `StageNode{stageId, libraryRef, dependsOn[], optional, mode}` + `DependsOn{nodeId, artifactTypes[], waitFor:'all'|'any', optional}`——声明式 DAG，团队从阶段库组装（F-1000b），三层合并（门禁只严不松 F-1002）。
- **运行时单真相 = `pipeline.json`**（M-ORC-01 每次阶段流转后从引擎状态重生成，对外只暴露这一份数据契约 C-X-03）：`{projectId, templateRef:{id,version}, stages:{stageId: StageState}}`——"这个项目跑到哪了"，不是编排定义。
- **绑定 = `StageConfig.templateRef`**：项目实例化时合并三层配置生成实例快照并锁定模板版本（F-1004，运行期零漂移），01 拉快照下发到各阶段 StageConfig（ADR-004），02/03/边车只消费不下发源。

**接缝 5 契约抽象落位**（详见 `接缝设计-编排层与引擎契约-v0.3.md`）：
- **`StageHandler.execute(StageContext, StageConfig) → StageResult`**（契约#1）：引擎无关执行单元；`StageResult.status` 四值 SUCCESS/FAILED/GATE_BLOCKED/NEEDS_REVIEW——门禁语义与执行语义分离（QC-05）；`failure{code, reason, retryable}` 持久化供 F-403 AI 消费。
- **`ArtifactRef`**（契约#2）：`{artifactId, type, stage, version, uri, checksum, producedBy, metaHeader{based_on}}`——Claim Check（内容落 S3，状态只存引用）；血缘（based_on L1 强制 / 漂移 L2 阻断；producedBy 审计；version 递增）。
- **`GateReport`**（契约#3）：`{l1, l2, l3, decision:'pass'|'block'|'flag', decidedBy, evidenceRef?}`——责任链"谁判定"即审计要素；evidenceRef 保留 L3 原始推理（F-405）。
- **`HumanGateRequest / HumanGateDecision`**（契约#4）：命令模式——决策封装为自包含命令，发送者（03 解释）与执行者（01 状态转移）分离（ADR-003），comment 反馈即数据（F-607）；`blocking` 表达宽松/阻断语义（）。
- **`TraceEvent / TraceSummary`**（契约#5）：span 树（trace→stage→gate/human-gate→tool-call）+ 观测事件 Claim Check（状态只存事件计数 + traceStoreRef，防膨胀）。

**模块接口清单（30 项，I-01~I-30）**：完整见 `reports/Phase4-多视图生成-系统架构师-逻辑与过程视图.md` §1.3。关键接口已在 §4.2 模块契约概要列出。

### 6.2 过程视图

三条主线时序见 §5（实例化执行 A / 门禁+人工把关 B / 观测流 C），完整 View Element 卡片与逐步骤标注见 `reports/Phase4-多视图生成-系统架构师-逻辑与过程视图.md` 第二部分。核心语义：
- 同步/异步边界与 QC-01~06 一一对应：执行调度异步持久化（Temporal）、阶段执行同步 HTTP（Activity 内）、审批 Update 同步确认、重跑 Signal 异步、观测 OTLP 全程旁路 + 干预收敛为命令。
- 三类状态严格分离跨模块传播不混淆（GATE_BLOCKED / FAILED / NEEDS_REVIEW，QC-05）。
- **待封口**：双进程 traceId 传播契约（FR-04，V-API-05 草案进契约 schema 后 span 父子关系成立）。

### 6.3 数据视图（ER + 存储）

**核心数据实体与关系（ER）**：

```
Project ──1:1── project_template_snapshot（模板版本锁定 F-1004）
Project ──1:N── pipeline.json.StageState（stageId 为键；7 态 + prevStatus + failure + basedOn）
StageState ──1:N── ArtifactRef ──1:1── S3 对象（内容，Claim Check；幂等覆盖写 + checksum + 版本递增）
Project ──1:N── ac-v{n} 快照链（不可变源：frozen + checksum 双写；分母不可变）
AC 条目 ←──N:1── test-case.maps_to（唯一映射源；L1 校验引用完整性）
test-case.based_on ──▶ 上游产物版本（漂移检测锚点：based_on.req_rev 落后 → L2/编排层阻断）
StageState ──1:1── GateReport ──1:1── evidenceRef（S3，L3 证据 JSON，Claim Check）
StageState.TraceSummary ──▶ 全量 TraceEvent（Langfuse + S3 JSONL 事实文件）
审批/产物动作 ──▶ audit_log（append-only）──复核── Temporal 事件历史（凭证源）
覆盖率 = f(ac_baseline, reviewed_maps)（纯函数单点计算）──▶ gateReport ──▶ ac_coverage_summary（读模型）
```

**数据流（单向 + 回流）**：
- **门禁数据流（PD-D1）**：`ac-baseline（不可变源）→(L1 校验 maps_to 引用完整性)→ maps_to（唯一映射源）→(纯函数 coverage，绑定 based_on.req_rev)→ coverage.json → gateReport（并入 L1/L2/L3 + decision）→ pipeline.json（status=blocked/failure 持久化）→ ac_coverage_summary → Dashboard`，回流：`未覆盖 AC 清单 + AI 草稿 → test-case 增量输入（分母不可变，只驱动分子；循环上限 + 例外审批）`。
- **执行/状态流（PD-C2/C3）**：编排层唯一写者 → 边车执行 → 产物写 S3（CAS v1）→ ArtifactRef 更新 → pipeline.json 重生成（原子写：temp→fsync→rename）→ 读模型同动作增量更新（单写者，可全量重建兜底）。
- **观测流（VE-D-11）**：workflow 内只记账 TraceSummary（确定性）→ Activity 后置实际 OTLP 上报 → Langfuse；边车对话事件 → 实例本地 JSONL（按 projectId 路由）；BHS evaluator 经 Langfuse v2 API 消费。

**存储架构（数据域 → 存储映射，部署决策 v1 云化定案）**：

| 数据域 | 主存储 | 具体表/对象 | 写者（唯一） | 一致性策略 |
|--------|--------|-------------|-------------|-----------|
| 执行状态（pipeline.json / StageState） | 云 S3 | `artifacts/{projectId}/pipeline/pipeline.json` | 编排层 M-ORC-01（重生成） | 原子写（对象 PUT 原子）；单写者；可重建 |
| 读模型（看板/报告/聚合查询） | RDS MySQL | `project_snapshot` / `artifact_meta` / `gate_summary` / `ac_coverage_summary` | M-ORC-01（同动作增量写） | 单写者事务；行级版本（CAS）；可全量重建 |
| 产物内容 | 云 S3 | `artifacts/{projectId}/{stageId}/{artifactId}@{version}.{ext}` | 边车上传 + M-ORC-04 ArtifactStore | 幂等覆盖写 + checksum（CAS v1，expectVersion） |
| AC 基线（不可变） | 云 S3 | `artifacts/{projectId}/req/ac-baseline/ac-v{n}.json` | 冻结审批流（显式升版本） | 不可变对象 + frozen + checksum 双写；L2 拦截写入 |
| L3 证据（evidence） | 云 S3 | `evidence/l3/{stageId}/{artifactId}/{attempt}.json` | M-ORC-02 | 不可变 append-only；只存引用（evidenceRef） |
| 业务事件表（门禁/人工/重跑摘要，低量） | RDS MySQL | 自研事件表（append-only） | 编排层 | append-only；无 UPDATE/DELETE |
| 观测事件（TraceEvent，高量） | Langfuse（ClickHouse）+ S3 JSONL 事实文件 | Langfuse 表；`events/{projectId}/{yyyy-mm}/trace-{traceId}.jsonl` | 编排层 Activity 上报 / 边车 | append-only；事件永不删除（N-08）；Claim Check；**JSONL 为计数权威源（V-OBS-03）** |
| 对话事件（OpenHands 事件流） | 边车实例本地 JSONL | 按 projectId 路由到实例 | 边车 | append-only；独立 persistence 根防文件锁（PoC finding 6）——**与云化 HA 冲突待封口（FR-08）** |
| 审计 | RDS MySQL | `audit_log`（append-only） | M-ORC-01（状态转移 + 审批，同动作原子）+ M-ORC-02（门禁判定，待定案） | append-only；无 UPDATE/DELETE；Temporal 事件历史为凭证源 |
| 配置（FlowTemplate/阶段库/门禁规则/提示词） | RDS MySQL | `flow_template`（版本行）/`project_template_snapshot`/`gate_rule`/`prompt_template` | 配置管理服务（M-ORC-05） | 每版一行不可变；active 唯一索引；发布=单事务 |
| Temporal 元数据 | RDS MySQL（分库） | `temporal` / `temporal_visibility` | Temporal server | Temporal 托管（事件历史不可变） |

**一致性策略总纲（三支柱）**：① 每键唯一写者（写者×键空间枚举表待定案，FR-01）；② CAS v1（产物幂等覆盖写 checksum+expectVersion；读模型行版本乐观锁；S3 条件写/版本化兜底；多实例 MySQL GET_LOCK 兜底）；③ 原子写（pipeline.json 对象原子 PUT；InnoDB 事务内"状态更新 + 读模型更新"同动作；事件先行 + 状态可重放，outbox 思想）。

**读模型表结构概要（MySQL 8.0 适配）**：`project_snapshot(project_id, template_ref_id, template_version, stage_id, status, prev_status, mode, failure_code, based_on, updated_at, PK(project_id,stage_id))`、`artifact_meta`、`gate_summary(project_id, stage_id, attempt, ...)`、`ac_coverage_summary(project_id, ac_version, denominator, numerator, coverage, below_threshold, unreviewed_list_ref)`——完整 DDL 见 `reports/Phase4-多视图-数据与部署-双架构师-view卡片.md` §1.4（SQLite 方案已按云化适配为 MySQL，部署决策 v1）。

### 6.4 部署视图（云化）

**节点拓扑（云服务 + 自托管容器，单 Region 多 AZ）**：见 §9 云化部署形态。核心结论：
- **云服务（托管）**：RDS MySQL 8.0（Multi-AZ，Temporal 分库 + 自研业务库）、RDS PostgreSQL/Aurora（Langfuse 主库）、ClickHouse Cloud/BYOC（Langfuse 分析库）、ElastiCache Redis（≥7, noeviction，Langfuse 队列）、云 S3（11 个 9，容灾锚点）。
- **自托管容器（无状态，多副本）**：Temporal server（frontend/history/matching）、Langfuse web+worker、自研编排层（`@dlc/api` Fastify 控制面 + `@dlc/worker` Temporal worker）、Python 边车（projectId 分片）、应用层 BFF/前端。
- **网络区域**：企业内网（专线/VPN）↔ 云 VPC（应用子网 / 数据子网 / S3 VPC Endpoint / NAT Gateway 仅出站 LLM+镜像）。
- **高可用矩阵**：RDS Multi-AZ + PITR + 跨区只读副本；S3 版本化 + 生命周期 + 跨区复制（容灾锚点）；Temporal 单 Region 多 AZ（Multi-Cluster 为 experimental 不依赖）；应用容器无状态多副本 + ALB。
- **容量关键参数**：`numHistoryShards` 首期定死不可改（建议 512，保守 1024）；Visibility 用 MySQL 高级 Visibility（8.0.17+），超大规模再切 OpenSearch；RDS IOPS 按 Temporal history 写密集压测规划。
- 部署单元清单（副本/资源规格）见 `reports/Phase4-多视图-数据与部署-双架构师-view卡片.md` §2.4；**待确认**：云厂商假设（AWS 为表达基准，C1）、容器平台（EKS vs ECS/Fargate，C6）、副本数压测（C5）、TLS 范围（A-SEC-3）。

### 6.5 跨切面视图（安全 / 可观测 / API / 日志）

> 完整 View Element 卡片见 `reports/Phase4-多视图生成-技术架构师-view卡片.md`；本节为定案摘要。

**安全（security）**：
- V-SEC-01 平台认证网关（应用层 BFF 前置，会话 + 角色路由 reviewer/admin/viewer，首期简易账号，SSO 预留 A-SEC-1）；审批决策命令携带 actor 入审计链（N-08）。
- V-SEC-02 Langfuse Basic auth（pk:sk env 注入）；V-SEC-03 Temporal 无内置认证 → VPC 子网 + 安全组网络隔离（mTLS 加固项 A-SEC-2）；V-SEC-04 执行边界（每 project/stage 独立 workspace + persistence 根，PreToolUse hook deny 优先，Stop hook 配套轮询上限 + 证据回传）；V-SEC-05 内容信任标记（F-302 上下文封闭 + provenance 前缀 + 提示词模板版本化 F-1003）；V-SEC-06 密钥 env 注入 + 生产替换默认密钥；V-SEC-07 静态加密（S3 SSE + RDS 存储加密 + 传输 TLS）；V-SEC-08 审计双源（Temporal 事件历史凭证 + audit_log 投影 append-only + evidenceRef）；V-SEC-09 租户隔离预留（首期 tenantId 固定，数据模型/鉴权中间件预留扩展点）。

**可观测性（observability）**：
- V-OBS-01 span 树规范（trace→stage→gate/human-gate→tool-call，parentSpanId；stage-start/end 合并；task 级首期以 tool-call 组 + 属性承载 A-OBS-3）；V-OBS-02 埋点归属表（阶段/门禁/人工/配置变更/重跑/工具调用/成本/查询各归其主）；V-OBS-03 事件三载体 + 计数权威源 = **S3 JSONL 事实文件**（先写 JSONL 再驱动 OTLP 上报；定时核对任务 JSONL vs Langfuse 落库数 vs 审计行数，偏差即告警；边车事件显式双写计数）；V-OBS-04 指标层（BHS evaluator / 执行率通过率 / 成本归因 / F-406 门禁元指标，统一 v2 API 出）；V-OBS-05 告警与熔断（阈值 / 无数据 F-606 / 熔断 F-603，干预命令经 01 状态守卫）。

**API 规范（api）**：
- V-API-01 控制面 HTTP API（Fastify，REST/JSON + contractVersion；查询只读；写仅两类窄入口——审批 Update 同步确认 / 重跑 Signal；写命令带 requestId 由 01 Update handler 幂等化）；V-API-02 边车接缝 API（`POST /v1/stages/run` / `POST /v1/stages/{stageId}/confirm` / `GET /v1/health`，语言无关 JSON + contractVersion，uuid5 conversation_id 幂等锚点）；V-API-03 接缝契约单一事实源（`@dlc/contracts` 六类 schema：StageContext / StageResult / FlowTemplate / GateReport / pipeline.json / TraceEvent；CI 生成 TS 类型 + Python pydantic，diff 非空即失败）；V-API-04 错误语义（GATE_BLOCKED/FAILED 走 **200 业务体**，状态在 body 不在 HTTP 码——防网关/客户端自动重试破坏 QC-05，映射规则须升级为硬契约，FR-06）；V-API-05 traceId 跨进程传播契约（W3C traceparent：HTTP header → Update/Signal payload → workflow 事件 → span 属性；跨通道关联键 projectId+traceId）——**草案待入契约 schema（FR-04）**。

**日志（logging）**：
- V-LOG-01 日志分层（编排层 TS worker + Fastify / 边车 Python / 应用层；与 OTLP trace 通道分离）；V-LOG-02 结构化 JSON 单行（必带 ts/level/logger/traceId/projectId/stageId/workflowId/message；workflow 内不写时间戳日志——确定性红线；敏感字段脱敏 F-1103）；V-LOG-03 采集管道（首期 stdout + 容器日志驱动，规模化 Vector/Fluentd）；V-LOG-04 保留策略（error/warn 长期、info 30 天默认、debug 不保留、归档 S3；建议 Phase 5 ADR 固化 A-LOG-2）。

---

## 7. 架构决策记录（ADR-001~010 完整清单）

> 编号说明（Phase 6 FR-12 修正落实）：系统架构师产出 ADR-002~005、技术架构师产出（卡片内编号有误标）按任务口径归一为 ADR-006~010，形成全局唯一编号表。状态：✅ 接受 / 🟡 提议 / 🔶 有争议。

| ADR | 标题 | 状态 | 决策 | 否决方案（摘要） | 关联 |
|-----|------|------|------|-----------------|------|
| ADR-001 | 执行引擎选型：Temporal + OpenHands | ✅ 接受 | Temporal = 编排底座（可靠执行），OpenHands = 工具层执行体（agent 干活），互补分工 | 纯 Temporal（无 agent 沙箱）；纯 OpenHands（三项地基需自建）；Multica/Dify/n8n（许可/付费墙）；Paperclip（深度改造=fork） | — |
| ADR-002 | 编排层内部 5 模块拆分（跑/拦·机器/拦·人/存/配） | 🟡 提议 | M-ORC-01~05 五语义模块，物理首期同进程（S-A9） | 3 模块（机器闸/人闸生命周期不同、存配故障域不同、编号混用）；单内核（三条不变量失去结构保障） | 001/003/004/005 |
| ADR-003 | 状态机属主 = M-ORC-01（A2） | ✅ 接受 | 状态转移唯一执行者 = 01；03 只出决策解释；审计随状态转移同动作原子（Update handler 归属 01，作废 P-X-03 的 02 表述） | 03 持 HITL 子状态机（双状态源）；应用层直改 StageState（绕过审计/B-02）；观测直改流程状态（QC-01/06） | 002/004/005 |
| ADR-004 | 配置下发式（A1） | ✅ 接受 | 01/05 双授权点；01 实例化时合并锁定快照，随 StageConfig 下发；02/03/边车不侧读 | 侧读配置库（多版本不一致、QC-03 失效、漂移）；热更新（破坏确定性）；代码即配置（违反 QC-03）；事件广播（影响面不可控） | 002/003/005 |
| ADR-005 | 门禁责任链 L1→L2→L3 + GATE_BLOCKED 语义 | ✅ 接受（有条件） | 短路责任链；GATE_BLOCKED 为返回状态非异常不触发自动重试；GateReport 唯一汇聚点；L3 判"产物质量"≠判"执行完成" | 门禁即异常（重试风暴/烧 token）；门禁并入执行（AI 自判完成）；管道全量（浪费 L3 成本）；单点大闸（硬编码）；规则中心化（无法统一） | 001/002/003/004 |
| ADR-006 | 双语言架构：TS 编排层 + Python 边车 | 🟡 提议（推荐接受） | 编排层 TypeScript；OpenHands 接入 = Python 边车（HTTP 接缝，`/v1/stages/run`/`confirm`/`health`）；边车只做一次 Conversation run | 纯 TS 换 Claude Code（契约重挂、证据作废、pin 弱）；纯 TS 自研 HTTP 桥（无先例持续维护）；纯 Python（Temporal Python SDK 未实跑、类型漂移、故障域耦合） | 001/007/008 |
| ADR-007 | 编排层框架：执行面纯 TS + Fastify 控制面 | 🔶 有争议 | 执行面（Workflow/Activity/DAG/状态机）= 纯 TS 函数模块（仅 temporalio，零框架）；控制面（查询/审批/重跑/配置 CRUD）= Fastify 独立进程；monorepo 包边界 = 模块边界 | NestJS（DI 引入非确定性风险、同进程无 RPC 收益低、Activity 薄）；单进程 Fastify 承载一切（生命周期耦合）；Hono（插件生态弱，备选） | 006/008 |
| ADR-008 | 接缝契约 = JSON Schema 单一事实源 + 三端生成链 | 🟡 提议（方向定案） | 六类 schema 语言无关版本化；L1 ajv / TS 类型 / Python pydantic CI 生成提交入库；生成后 diff 非空即失败 | Zod（Python 无等价，双语言漂移）；手写双端类型（无单一事实源）；TypeBox（待小验证）；OpenAPI 全量（接缝非全 HTTP 面） | 006/007/009/010 |
| ADR-009 | 存储选型：产物/AC→云 S3；读模型/事件/审计/配置/Temporal→RDS MySQL | 🟡 提议 | StorageProvider 接口 + 云 S3；读模型/审计/事件/配置 → RDS MySQL 8.0 同实例分库；Temporal → MySQL 8.0.19+（官方一级支持）；配置版本行 + 不可变实例快照 | 本地 FS + SQLite 首期（云化替换，多实例单写者作废）；MinIO 首期（多余自托管有状态组件，保留为扩展实现）；Postgres 统一（"统一 MySQL"也不可行——Langfuse 强制 Postgres） | 007/008/010 |
| ADR-010 | Langfuse 保留 + 云化（观测/eval 底座） | ✅ 接受 | 保留 Langfuse = 观测/eval 产品化层（OTLP 进 / v2 API 出）；SK-07 自研 BHS/门禁/成本/熔断，职责不重叠；依赖云化（RDS Postgres + ClickHouse Cloud/BYOC + ElastiCache + 云 S3） | 去掉 Langfuse 完全自研（35-84 人日不划算）；去 Langfuse 保留 ClickHouse（v4 强制 CH 栈，不用 Langfuse 不应引 CH）；Langfuse Cloud 闭源 SaaS（N-07 冲突 + 供应商治理） | 001/008/009 |

**各 ADR 完整内容（上下文/决策/备选否决理由/理由/后果/争议）**：见
- ADR-001：`ADR-001-执行引擎选型-Temporal与OpenHands.md`（本报告 §7 表格为摘要，否决理由详见原文 §三）；
- ADR-002~005：`reports/Phase5-架构决策记录-系统架构师-ADR-第1轮.md`；
- ADR-006~010：`reports/Phase5-架构决策记录-技术架构师-adr卡片.md`（编号已按本报告归一）。

**争议 / 待确认汇总（Phase 5 交叉挑战结论，risk_reviewer）**：
1. ADR-007 框架争议降级：执行面纯 TS 无争议（硬约束）剥离；"Fastify vs NestJS"仅控制面局部选择；若 Fastify 胜出，用 Architecture Test + monorepo lint 把"团队自律"升级为结构手段。
2. ADR-006 DeepSeek 生产接入：真实推理 PoC 升级为必做前置 + 定义回退路径（Claude Code/自托管/litellm）+ 成本归因与供应商解耦；litellm 网关正式纳入实施评估。
3. ADR-003 审计"原子"失败语义（强一致回滚 vs 弱一致核对，二选一）；审计写入通道全集（状态转移 01 + 门禁判定 02 + 人工决策随命令 01）显式建模。
4. ADR-005 L3 block 工程条款：attempts 上限（≥3 → 转人工/降级 shadow）、F-402 升级达标标准量化、F-1002 例外条款（评估器劣化可降回 shadow）、复核复用 03 通道；GATE_BLOCKED HTTP 映射升级为契约#3 修订级硬约束。

---

## 8. 风险与未解决问题

### 8.1 风险矩阵（FR-01~12）

> 最终风险矩阵来自 Phase 6 正式轮（risk_reviewer），编号 FR-xx 统一消解两套旧 R-xx 编号。级别 = 可能性 × 影响综合判定；🔴 ★★★ = 最严重 3 风险；🟠 = 高优先级；🟡 = 中优先级。完整 Risk 卡片（描述/缓解/负责人）见 `reports/Phase6-架构风险评审-risk_reviewer-最终轮.md` §一。

| 风险 | 级别 | 可能性 | 影响 | 涉及 QA | 缓解策略（摘要） | 负责人 |
|------|:---:|:---:|:---:|---------|----------------|--------|
| **FR-01** 状态唯一真源稀释（多实例写者 + 锁载体 + requestId）★★★ | 🔴 | 高 | 高 | QC-01/QC-02 | 16 键空间写者枚举表 + 锁载体=DB 租约（workflow 内零锁）+ requestId=内容哈希（不含 timestamp）+ traceId 8 跳契约（源码实证 Temporal 拦截器不携带 W3C、默认 propagator 为 noop）；见 `reports/Phase6-风险封口结论-FR010206.md` | 系统+数据+技术架构师 |
| **FR-02** 01 汇聚点复杂度（审计原子 + 汇聚原子载体 + failure 载体）★★★ | 🔴 | 中 | 高 | QC-01/QC-05/QC-06 | 审计=弱一致核对（B 方案）+ 单一写者=01 审计投影 Activity + GateReport 权威副本存 Temporal StageState + failure.reason 事件流 append-only；见 `reports/Phase6-FR02封口-审计门禁原子性三件套.md` | 系统+数据+技术架构师 |
| **FR-03** LLM 模型层可插拔验证缺口（litellm 网关 + 成本归因 + 回退路径）★★★ | 🟡 | 中 | 高 | QC-02/F-701~704/N-01~03 | litellm 网关方案成立（换模型=改配置、OpenHands 零改动）；provider 前缀/成本出账/限流均验证；**真实推理待 DEEPSEEK_API_KEY**（tool calling/长对话/限流实测/成本对账清单见 `poc-llm-gateway/PoC报告.md`） | 技术架构师+PoC 工程师+用户 |
| **FR-04** 双进程 traceId 传播契约缺失 | 🟠 | 高 | 中高 | QC-02/QC-04/QC-06 | traceId 传播进 T-ADR-004 契约 schema（traceparent→Update/Signal→workflow→span）；Temporal tracing interceptor 验证；跨通道关联键 projectId+traceId 定案；过程视图补跨进程时序 | 系统+技术架构师 |
| **FR-05** 事件三载体一致性核对机制未定 + schema 覆盖不全 | 🟠 | 中高 | 中高 | QC-06/QC-02/QC-03 | 核对任务定案（编排层定时 job：JSONL vs MySQL 事件表 vs Langfuse v2 API，偏差即告警+入审计）；Langfuse 207 补偿（本地队列重传 or 显式降级标记）；编排层内部 TS 类型纳入 schema 覆盖；计数权威源正式定案 | 数据+技术架构师 |
| **FR-06** L3 block 工程条款缺失 + GATE_BLOCKED HTTP 映射未定 | 🟠 | 中 | 中高 | QC-05/QC-01/QC-03 | L3 熔断/量化升级/劣化可回退/复用 03 通道四条条款 + HTTP 定案 200 业务体（C1~C5 硬契约，否决 409/422）；见 `reports/Phase6-FR06封口-...md` | 系统架构师+质量分析师+用户 |
| **FR-07** 跨存储血缘断点 + "假完成"窗口 + L1 读 S3 降级 | 🟠 | 中高 | 中高 | QC-06/QC-02/QC-05 | 孤儿/缺失对账 job（S3 list vs ArtifactRef 集，fail-closed 阻断消费）；ArtifactRef.readiness 显式状态位；L1 读 S3 失败 fail-closed+告警；血缘权威源 = S3 对象头；CRR 容灾演练 | 数据+系统+基础设施架构师 |
| **FR-08** 边车本地盘事件 vs 云化 HA + GET_LOCK 会话级锁 | 🟠 | 中 | 中高 | QC-06/QC-01/QC-04 | 边车事件远端持久化（S3/MySQL，本地仅缓存）或显式降级 + 修订 N-02 口径；锁场景枚举；GET_LOCK 仅短事务场景（验证连接池行为），长持锁用租约表 | 数据+基础设施+技术架构师 |
| **FR-09** N-07 边界未裁决（LLM 出网 + 云厂商/网络 + CH vs BYOC） | 🟠 | 中 | 中高 | N-07/QC-01/成本 | N-07 边界实施前尽早裁决（接受出网 NAT 白名单+脱敏 vs 私有化 LLM GPU 池）；C1/C2 定案；C4 随 N-07 裁决；私有化 LLM 则新增 GPU 容量评估 | 基础设施架构师+用户+合规 |
| **FR-10** 云化容量与成本规划（shards/IOPS/副本/平台） | 🟠 | 中 | 中高 | 成本/QC-01/性能 | numHistoryShards 首期定案（512，保守 1024）；RDS IOPS 按 Temporal history 写密集压测（含同实例分库争抢）；C5 副本压测调整 / C6 平台定案；成本预算锚点；**blob 导出（数据不锁定）排期实施** | 基础设施架构师+用户 |
| **FR-11** 团队组织与技能风险（双栈 + 边界 + 自律依赖） | 🟡 | 中高 | 中 | 可维护性/交付 | 模块边界=分工边界定案（5 语义包）；双栈技能计划；Architecture Test + monorepo lint 强制边界作为实施前置项；明确 5 语义/3 物理仓库形态 | 用户/PM+系统架构师 |
| **FR-12** 决策治理（ADR 编号冲突 + 存量项目策略 + 暂缓项） | 🟡 | 中 | 中 | 决策可追溯/QC-03 | 统一 ADR 编号表（本报告已落实 ADR-001~010）；产品确认存量项目治理策略（通知/opt-in 重实例化）；E1/eval 暂缓项排入实施清单 + 决策触发条件 | 用户/PM+系统+质量分析师 |

### 8.2 QA 验证表（Top3 质量属性 + QC-01~06）

**Top3 质量属性达标评估（Phase 6）**：

| 质量属性（Top3） | 目标（QA-S01~S08 主题） | 当前架构评估 | 达标判定 | 主要差距（风险映射） |
|------------------|------------------------|-------------|:---:|----------------------|
| **可靠性**（Top1） | 断点续跑、防双跑、活动级 at-least-once 幂等、事件不丢（N-02）、门禁不误重试 | Temporal durable execution + REJECT_DUPLICATE + 三层防双跑 + 幂等覆盖写均 PoC 实证（kill -9 不丢、GATE_BLOCKED 不触发自动重试）；故障域隔离 | ⚠️ **达标（有条件）** | 多实例写者未枚举（FR-01）、锁载体未定（FR-01/08）、边车本地盘事件无副本（FR-08）、审计/门禁汇聚原子失败语义未封口（FR-02） |
| **可观测性 / Traceability**（Top2） | traceId 贯穿所有模块边界、产物血缘、目标穿透、事件 Claim Check 不丢、无数据显式建模 | span 树规范 + 埋点归属表 + 计数权威源方案（JSONL 倾向）+ traceId 传播契约草案均已设计但多为"草案/倾向"未进契约 | ❌ **部分达标** | traceId 跨进程契约未定案（FR-04，唯一硬缺口）、三载体核对机制未定（FR-05）、跨存储血缘断点 + 假完成窗口 + L1 读 S3 降级（FR-07） |
| **可配置性**（Top3） | 流程行为全配置化（F-1000）、版本化人审（F-1004）、门禁只严不松（F-1002）、无硬编码旁路 | FlowTemplate 声明式 DAG + 三层合并 + F-1005 校验 + 契约单一事实源（CI 生成 + diff 非空即失败）结构性达标 | ✅ **基本达标（有条件）** | 配置变更只对新项目生效需产品确认（FR-12）、三层合并复杂度为最大实现复杂度、Fastify 归属歧义（低） |

**QC-01~06 逐条验证（Phase 5 收口后，综合 quality_analyst + risk_reviewer）**：

| QC | 验证内容 | 判定 | 依据 / 未封口项 | 风险映射 |
|----|---------|:---:|----------------|---------|
| QC-01 可靠执行唯一归属 | 断点续跑/防双跑/幂等收敛唯一底座，业务模块不自建重试/锁/恢复 | ⚠️ 达标（有条件） | 3 个稀释口：锁/租约载体未定、requestId 生成方未定、多写者未枚举（被部署决策显性化但仍未枚举） | FR-01/FR-02/FR-08 |
| QC-02 Traceability 贯穿 | traceId 贯穿 + 产物血缘 + 目标穿透，跨模块不中断 | ❌ **部分达标** | R-01/R-05 未封口（被 Fastify 多副本放大为硬缺口）；跨存储血缘断点（孤儿/悬空引用检测落点悬空） | FR-04/FR-07 |
| QC-03 配置唯一入口 | 配置不被硬编码旁路，schema 双侧同步 | ⚠️ 达标（有条件） | 契约单一事实源已结构性加固；Fastify 归属歧义未定；配置变更只对新项目生效待产品确认 | FR-12/FR-05 |
| QC-04 上下文封闭/安全 | AI 输入面 = 产物 + 配置，写边界收窄，无旁路 | ⚠️ 达标（依赖 H-2） | 挂载点 A（PreToolUse deny）位置依赖 H-2 未实证；DeepSeek 生产接入未确认（全案唯一二开风险点） | FR-03 |
| QC-05 门禁/执行语义分离 | GATE_BLOCKED 不触发自动重试、三态可区分、完成判定非 AI | ⚠️ **达标（有条件）** | HTTP 映射 200 业务体（C1~C5）+ GateReport 汇聚原子 + failure 载体；剩余条件=shadow 数据校准（阈值已定案 2026-08-29） | FR-06/FR-02 |
| QC-06 观测数据完整性 | 事件不丢、无数据显式建模（NO_DATA ≠ 通过） | ⚠️ **达标（有条件）** | ✅审计/事件写者已收敛（FR-02）；剩余=核对任务参数（FR-05）、边车事件远端持久化（FR-08）、L1 读 S3 降级（FR-07） | FR-05/FR-07/FR-08 |

**验证总体结论**：无"不达标"级推倒重来（Phase 3 存储选型冲突已被 ADR-009 + 部署决策 v1 收敛；四类 schema 同步已被 ADR-008 落地）；部分达标集中在**同一族缺口——"跨进程/跨存储一致性"**（FR-04/05/07/08），印证 Level 2 核心矛盾"局部缓解、边界消散"。
**改判条件（双口径表述）**：若 traceId 传播契约进 schema（FR-04）+ 计数权威源与核对任务定案（FR-05），则 QC-02 改判"达标（有条件）"、QC-06 改判"达标（有条件）"。

### 8.3 未解决问题（10 条，按对架构的影响排序）

| # | 问题 | 来源 | 状态 | 对架构的影响 | 映射风险 | 建议决策时限 |
|---|------|------|------|-------------|---------|-------------|
| 1 | **N-07 边界裁决**：① LLM API 出网 vs 私有化 LLM（C3）；② 云厂商假设（C1）；③ 专线 vs VPN（C2） | infra C1~C3 | 拿不准（C3 最高优先） | 决定整个部署形态（GPU 池有无、VPC=内网延伸是否成立）、合规红线、成本量级；裁决错 = 部署返工 | FR-09 | 实施前尽早（最优先） |
| 2 | **LLM 模型层可插拔验证**（原 DeepSeek 生产接入）：litellm 网关方案能否让 OpenHands 开箱驱动任意模型 | risk_reviewer 挑战 2 / R-03 |  | 网关方案成立；真实推理清单留待 DEEPSEEK_API_KEY | FR-03 | 有 key 后跑真实推理清单 |
| 3 | "每键唯一写者"写者枚举表 + 锁/租约载体 + requestId 生成规则 | 16 键空间枚举表 + DB 租约 + requestId 内容哈希（FR-01） | 无 | FR-01/FR-08 | — |
| 4 | **traceId 跨进程传播契约定案**：V-API-05 草案进契约 schema（HTTP→Update→workflow→span）+ 跨通道关联键 + Temporal tracing interceptor 验证 | QC-R-05 / R-04 | 草案未入契约 | QC-02（Level 2 核心指标）唯一硬缺口；span 树断裂 → BHS/审计/回放全部失真 | FR-04 | 与 #3 同批定案 |
| 5 | 审计/门禁原子性三件套 | 审计弱一致核对 + GateReport 存 Temporal StageState + failure 事件流（FR-02） | 无 | FR-02 | — |
| 6 | L3 block 工程条款 + GATE_BLOCKED HTTP 映射 | L3 四条款 + HTTP 200 业务体（FR-06，C1~C5） | 无 | FR-06 | — |
| 7 | **ADR 编号冲突修正（已在本报告落实）+ 配置变更只对新项目生效的产品确认**（存量项目治理策略：通知/opt-in 重实例化） | QC 报告"必须调整#1" / R-12 | 编号已修正；产品确认未做 | 存量项目门禁强度不随策略升级 | FR-12 | 产品评审 |
| 8 | **Langfuse 三岔路口**：CH Cloud vs BYOC（依赖 N-07）、E1 首期秒级回放、eval/实验功能面 | 部署决策 v1 暂缓 | 暂缓（设触发条件） | 决定 Langfuse 使用面大小与事件存储演进时机；CH 选型错 = 部署返工 | FR-09/FR-12 | 随 N-07 裁决 + 回放实测触发 |
| 9 | **云化容量参数定案**：numHistoryShards（首期定死）、RDS IOPS 压测、副本数/容器平台（C5/C6）、C9 多维分析需求、blob 导出排期 | infra C5~C9 / 部署决策 v1 | 未压测 | 容量上限锁死（shards 不可改）、成本无锚点、IOPS 争抢 | FR-10 | 实施排期时（部署前压测） |
| 10 | **团队与选型收尾**：框架争议降级（控制面 Fastify vs NestJS）、应用层技术栈 A2、模块边界=分工边界、5 语义/3 物理仓库形态 | R-08 / ADR-006/007 | 未定案 | 交付速度与可维护性；A2 若非 TS 则契约类型优势需重估 | FR-11 | 团队技能评估后定 |

**低影响待确认项（不阻塞，随实施推进）**：A-SEC-1 平台用户体系（简易账号 vs SSO）、A-SEC-2 Temporal mTLS 加固项、A-SEC-3 编排层↔边车 TLS、A-SEC-4 审计 hash 链（随 N-08 合规强度）、A-OBS-2 告警通知通道、A-OBS-3 task 级挂载点（tool-call 组 vs 独立 span）、A-LOG-2 日志保留周期、C7 Temporal Visibility（MySQL 高级可见性）、C8 观测事件检索延迟复核（Langfuse v2 API 已 PoC 秒级）、C10 MinIO 作废（若 C1 为纯内网私有云则重新启用）。

### 8.4 风险缓解优先级

**如果只能先解决 5 个**（排序依据：影响 × 可能性 × 紧迫性 × 缓解成本）：

| 优先级 | 风险 | 理由 |
|:---:|------|------|
| 1 | **FR-01 状态唯一真源（写者枚举 + 锁载体 + requestId）** | 多实例形态下写者冲突是**实施期最早、最确定会兑现**的一致性点；QC-01 是可靠性 Top1 的锚，击穿即 Level 2 立命根基失效。设计期低成本、实现期高代价——**越早定越便宜** |
| 2 | **FR-03 LLM 模型层可插拔验证** | 全案执行体依赖 LLM 但只做过机制级验证；litellm 网关 + 真实推理 PoC 是**实施前必经里程碑**，失败则触发回退路径决策，拖到实施中段发现 = 最贵 |
| 3 | **FR-09 N-07 边界裁决（LLM 出网 + 云厂商/网络 + CH vs BYOC）** | 合规硬约束且**决定整个部署形态**，裁决越晚返工成本越高（部署返工 = 最高代价形态）；不解决则 FR-10 容量成本规划无从锚定 |
| 4 | **FR-02 01 汇聚点复杂度（审计原子 + 汇聚原子载体 + failure 载体）** | 01 是全系统正确性最关键的**单一代码路径**；封口项全部是**设计期可定、实现期不可逆**的决策 |
| 5 | **FR-04 双进程 traceId 传播契约** | QC-02（Level 2 核心指标）**唯一硬缺口**且可能性=高；缓解是"补契约 schema"的**低垂果实**（成本低、收益高） |

**若只能先解决 3 个（最严重三角）**：**FR-01 → FR-03 → FR-09** —— "可靠执行唯一归属（正确性地基）→ 执行体可用（能力地基）→ 合规与部署形态（环境地基）"，三者先定，其余风险才有可执行的缓解语境（FR-05/07/08 跨存储一致性族可在 FR-01/02 的枚举表与原子语义定案后顺带收敛）。

---

## 9. 云化部署形态（引用部署架构决策）

> 本报告部署视图（§6.4）与本节均以 `部署架构决策-云化与高可用-v1.md`为基准；完整拓扑/HA 矩阵/部署单元清单见 `reports/Phase4-多视图-数据与部署-双架构师-view卡片.md` §二。

**决策摘要（部署架构决策 v1）**：
- **目标**：高可用 + 容灾 + 尽量用云产品（RDS 等）替换自托管有状态组件。
- **核心发现**：所有组件的存储/中间件都**不是内嵌的**，均可外接云托管服务；唯一必须自托管的是**三个无状态应用容器**（Temporal server / Langfuse web+worker / 自研编排层+边车）。
- **结论**："统一 MySQL(RDS)" 不可行（Langfuse 强制 Postgres），收敛为"**两类云数据库 + 三个托管中间件 + 云 S3**"：RDS MySQL（Temporal 分库 + 自研业务库，同实例分库 temporal/temporal_visibility/业务库）+ RDS PostgreSQL/Aurora（Langfuse 主库）+ ClickHouse Cloud/BYOC（Langfuse 分析库，v4 ≥25.12）+ ElastiCache Redis（≥7, noeviction）+ 云 S3（产物/AC/evidence/pipeline.json/Langfuse 事件，**容灾锚点**）。
- **HA/DR 要点**：RDS Multi-AZ + PITR + 跨区只读副本；S3 11 个 9 + 版本化 + 生命周期 + 跨区复制（Langfuse"事件先落 S3 再入 ClickHouse"使 S3 成为容灾锚点）；Temporal 单 Region 多 AZ（Multi-Cluster Replication 为 experimental 不做生产依赖）；应用容器无状态多副本 + ALB。
- **实施注意（部署决策 v1 §五）**：Temporal schema 迁移走 temporal-sql-tool/auto-setup（mysql/v8 版本化）；Visibility 用 MySQL 高级 Visibility（8.0.17+），超大规模再切 OpenSearch；**numHistoryShards 首次部署即定死**（按峰值规划，建议 512 保守 1024）；Langfuse web/worker 必须自托管（除非闭源 Cloud）并替换所有默认密钥；自研编排层与 Temporal 共用一个 RDS MySQL 实例分库；边车对话事件实例本地盘（按 projectId 路由）。
- **Langfuse 保留决策（部署决策 v1 §七）**：保留 Langfuse 作为观测/eval 产品化底座；职责边界 = Langfuse（trace 查询面/回放/eval/实验/告警引擎，OTLP 进 / v2 API 出）+ SK-07 自研（BHS/门禁/成本归因/熔断）；三个暂缓岔路口（N-07 → CH Cloud vs BYOC；E1 秒级回放；eval 功能面）见 §8.3 未解决问题 #8。
- **拓扑图（概念）**：

```
┌─────────────────────────────── 企业内网（用户/评审人/管理层）──────────────────────────────┐
│  应用层 UI（看板/审批/配置台） ── 专线 / VPN（数据不出内网 N-07 的桥）───────────────────────┐
└─────────────────────────────────────────▼───────────────────────────────────────────────────┘
┌─────────────────────────────── 云 VPC（单 Region 多 AZ）───────────────────────────────┐
│  ┌──────── 应用子网（私有，自托管无状态容器，多副本 + ALB）───────────────────────┐      │
│  │ 编排层 API(Fastify) · 编排层 Temporal Worker · Temporal server(frontend/      │      │
│  │   history/matching) · Langfuse web/worker · Python 边车(projectId 分片) ·      │      │
│  │  应用层 BFF/前端                                                               │      │
│  └──────┬────────────────────────────────────────────────────┬───────────────────┘      │
│         │ 私有子网隔离（安全组）                             │ OTLP / v2 API             │
│  ┌──────▼──────── 数据子网（仅应用子网可达）──────────────┐  │                           │
│  │ RDS MySQL 8.0（Temporal 分库 + 自研业务库）           │  │                           │
│  │ RDS PostgreSQL/Aurora（Langfuse 主库）               │  │                           │
│  │ ElastiCache Redis（Langfuse 队列）                   │  │                           │
│  │ ClickHouse（BYOC 在 VPC 内 / 云托管，Langfuse 分析库）│  │                           │
│  └──────────────────────────────────────────────────────┘  │                           │
│  S3（VPC Endpoint 访问，不走公网）◀── 产物/AC基线/pipeline.json/evidence/Langfuse 事件     │
│  NAT Gateway（唯一出公网通道：LLM API + 镜像拉取）──▶ DeepSeek/Claude API ★N-07 张力点    │
└─────────────────────────────────────────────────────────────────────────────────────────────┘
```

**网络分段设计**：企业内网（用户，首期认证开放，F-1104 预留多租户）/ 应用子网（私有，ALB 唯一入口）/ 数据子网（仅应用子网安全组可达，无公网 IP）/ S3 访问（VPC Endpoint，流量不出 AWS 骨干网）/ 出公网（NAT Gateway 仅出站，白名单：LLM API + 镜像拉取）/ 内网↔云桥（Direct Connect 或 IPSec VPN，可选 PrivateLink）。
**待确认（FR-09/FR-10）**：云厂商假设（AWS 为表达基准，C1）、N-07 例外（LLM 出网 vs 私有化 LLM GPU 池，C3）、ClickHouse Cloud vs BYOC（C4）、容器平台（C6）、副本数压测（C5）、numHistoryShards/IOPS 容量压测。

---

## 10. 附录

### 10.1 术语表

| 术语 | 定义 |
|------|------|
| **Agentic DLC Level 2** | 阶段级 AI 集成（Phase-Level AI Integration）：AI 贯穿 ALM/DevOps/QA 工具链多个 SDLC 阶段，阶段间仍由人工缝合；关键指标 = Traceability |
| **SK-06 编排层** | 自研流程控制与协调层：六阶段状态机、门禁编排、多 agent 调度、打回回流；可靠执行由 Temporal 托管 |
| **SK-07 监控层** | 指标采集（BHS）/异常检测/优化建议；BHS 计算走 Langfuse evaluator，干预经编排层状态守卫 |
| **Temporal** | 可靠执行运行时底座（durable execution）：断点续跑、防双跑、人工挂起零资源、事件历史 |
| **OpenHands** | 工具层 AI agent 执行体（SDK v1.43.1 锁定）：agent 执行/沙箱/事件流/hooks/OTel |
| **Langfuse v4** | 观测/eval 产品化底座：trace 查询面/回放/eval/实验/告警引擎；OTLP 进 / v2 API 出 |
| **StageHandler** | 引擎无关执行单元接口：`execute(context, stageConfig) → StageResult`（接缝契约#1） |
| **FlowTemplate** | 数据驱动流程定义（声明式 DAG 图：StageNode + dependsOn + 配置），三层配置合并 + 版本化人审（F-1000/F-1004） |
| **pipeline.json** | 运行时状态快照（"这个项目跑到哪了"），编排层每次阶段流转后重生成，对外唯一数据契约 |
| **StageState** | 阶段状态：7 态（pending/in-progress/needs-review/done/blocked/failed/skipped）+ prevStatus + failure + basedOn |
| **GATE_BLOCKED** | 门禁打回返回状态（非异常，不触发引擎自动重试）；与 FAILED（可自动重试）/ NEEDS_REVIEW（人工挂起）三态分离 |
| **Claim Check** | 引用/内容分离模式：引擎状态只存 ArtifactRef（uri + checksum），内容落外部存储按需取回 |
| **based_on** | 产物输入版本快照（req_rev/arch_rev…）：L1 强制、漂移 L2/编排层阻断，Traceability 血缘锚点 |
| **contractVersion** | 契约版本号：schema 变更即契约版本变更，L1 校验版本兼容，防工具版本漂移 |
| **BHS（行为健康分）** | 0-100 行为质量指标：`100 − (Rf×15 + Rb×20 + Rh×30 + S×5 + T×2)`（语义回退/实现回退/幻觉回退/冗余步数/Token 异常） |
| **L1/L2/L3 门禁** | L1 规范检查（JSON Schema）→ L2 规则检查（OPA/规则）→ L3 AI 评估（默认 shadow 标记不阻断） |
| **HITL** | 人工把关（Human-in-the-Loop）：阶段级 humanGate（Temporal Signal/Update 零资源挂起）+ 引擎级 ConfirmationPolicy（动作级）双层 |
| **QC-01~06** | 模块划分质量检查清单（质量属性分析师 Phase 2 产出）：可靠执行唯一归属 / Traceability 贯穿 / 配置唯一入口 / 上下文封闭 / 门禁-执行语义分离 / 观测数据完整性 |
| **FR-01~12** | 最终风险编号（Phase 6 定案，统一消解两套旧 R-xx 编号） |
| **M-ORC-01~05** | 编排层五语义模块：01 跑（引擎核心）/ 02 拦·机器（门禁）/ 03 拦·人（人工把关）/ 04 存（产物契约库）/ 05 配（配置管理） |

### 10.2 配套文档索引

- 需求基线 → `需求文档-ai-dlc-l2打包项目-v1.md`
- 接缝契约（5 契约 + F-1000 数据驱动流程引擎）→ `接缝设计-编排层与引擎契约-v0.3.md`
- 引擎选型 → `ADR-001-执行引擎选型-Temporal与OpenHands.md`、`PoC对比汇总-引擎选型.md`、`平台调研汇总-20260826.md`
- 云化部署 → `部署架构决策-云化与高可用-v1.md`
- 覆盖率门禁 → `覆盖率门禁-方案-v1.md`、`SK04-用例粒度档位设计-v1.md`
- 测试环节流程 → `）
- 测试策略 → **待补充**（TESTING.md 未在本次输入中）
- 部署运维手册 → **待补充**（DEPLOYMENT.md 未在本次输入中；暂以 `部署架构决策-云化与高可用-v1.md` 与 §9 为部署依据）
- API 规范（完整）→ **待补充**（api/ 目录未在本次输入中；契约 schema 以 `接缝设计-编排层与引擎契约-v0.3.md` + ADR-008 为源头）
- 演进路线 → **待补充**（ROADMAP.md 未在本次输入中；暂以需求文档 §2.4 分期 + §8.3 未解决问题为演进依据）

### 10.3 编号治理

ADR 全局编号 ADR-001~010、模块编号 M-ORC-01~05、风险编号 FR-01~12 全局唯一连续。

---

*报告完 — ai-dlc-l2 系统架构设计 v1。全文共 10 章：设计要点 / 系统上下文 / 架构驱动 / 系统分解 / 核心协作流程 / 架构视图 / 架构决策记录（ADR-001~010）/ 风险与未解决问题（FR-01~12 + QC 验证 + 10 未解决 + 缓解优先级）/ 云化部署形态 / 附录。*
