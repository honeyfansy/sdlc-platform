# 引擎 PoC 对比汇总 — Temporal vs OpenHands（定案稿）

> 状态：✅ 两份 PoC 均完成（Temporal 8/9 ✅；OpenHands 17/17 ✅）
> 来源：`poc-temporal/PoC报告.md`、`poc-openhands/PoC报告.md`
> 配套：`archived/接缝设计-编排层与引擎契约-v0.2-历史基线.md`（验证基准）

---

## 一、验证结果对比（8+1 项）

| 验证项 | 对应契约 | Temporal | OpenHands | 胜出 |
|---|---|---|---|---|
| 1. 三阶段顺序流转 + 产物生成 | #1/#2 | ✅ 事件历史即顺序凭证，产物带元信息头 | ✅ pipeline.json req/arch/dev=done，3 ArtifactRef 校验通过 | 平 |
| 2. 产物引用持久化（重启不丢） | #2 | ✅ worker + server 双重启验证 | ✅ append-only 事件流落盘 + 磁盘重建索引恢复 | 平 |
| 3. L1 规范检查拦截不合格产物 | #3A | ✅ GATE_BLOCKED 状态返回，打回重试 v1→v2 | ✅ 三种形态：内联 + PreToolUse hook + Stop hook | OpenHands（形态更多） |
| 4. L3 shadow 标记不阻断 | #3B | ✅ risk=high 标记后 test 继续，COMPLETED | ✅ flag 不阻断，SUCCESS 流转继续 | 平 |
| 5. 人工把关（dev→test 确认/打回） | #3C/#4 | ✅ Signal 零资源挂起；批准/打回 + 审计链 | ✅ 双层：编排层 approve/reject + 引擎级 ConfirmationPolicy | 平（Temporal 挂起更省资源） |
| 5b. 人工把关按阶段可配置 | #4 | ✅ 全关全自动；dev-verify 单独开 | ✅ humanGate=false → 决策器 0 调用全自动 | 平 |
| 6. 断点续跑（kill 进程重启） | H3 | ✅ **原生**：工作流级 at-most-once，活动级 at-least-once | ✅ 事件恢复 + 编排层自建状态恢复（req/arch 未重跑） | **Temporal**（原生 vs 自建） |
| 7. 防双跑（幂等） | — | ✅ **原生**：WorkflowId 唯一 + 显式 REJECT_DUPLICATE | ✅ 需自建：状态守卫 + flock 租约 + 确定性 ID | **Temporal**（原生 vs 自建） |
| 8. Langfuse trace 接入 | #5 | ⚠️ SDK 上报路径 ✅，真实服务未起 | ✅ OTLP 导出实际命中 stub，Langfuse 端点兼容 | OpenHands（OTel 原生） |

## 二、环境与验证深度

| 项 | Temporal | OpenHands |
|---|---|---|
| 运行方式 | docker-compose（temporal+postgres16+ui），SDK 1.9.3 TS | openhands-sdk v1.43.1 进程内运行级（官方源码即装即验）+ Docker sanity |
| LLM | mock（无 key，含 DeepSeek 接入点） | mock（自建 OpenAI 兼容确定性剧本） |
| 验证深度 | 35 条结构化证据 + trace 事件流 + worker/server 双重启 | 17/17 项 + 官方源码行号佐证 + 事件流/hook/OTel 真实代码路径 |

## 三、接缝契约发现（对 v0.2 设计的调整建议）

| 契约 | Temporal 发现 | OpenHands 发现 |
|---|---|---|
| #1 执行单元 | GATE_BLOCKED 状态返回天然不触发重试；建议 StageState 补 failure 字段 | adapter 是接缝实质（编排层契约↔OpenHands 对象模型翻译层），必须自研；确定性 conversation_id 是幂等/续跑锚点 |
| #2 产物契约 | Claim Check 通过；建议"同 artifactId 覆盖写+checksum"幂等约定；补 producedBy | 事件 ID 须 UUID/hex 格式；pipeline.json 由编排层重生成与设计一致；无需调整 |
| #3 门禁挂载 | L1 内联/L3 回调验证；shadow 不阻断；建议定义 evidenceRef + 转阻断路径 | 三种挂载形态全验；PreToolUse deny 比 Stop exit 2 干净（Stop 需轮询上限防死循环）；hook 与 Claude Code 契约同构可复用 |
| #4 人工把关 | Signal 零资源挂起✅；人工节点状态恢复 bug 已修；**F-503 与清单"打回"语义冲突待统一**；防双跑须显式 REJECT | ConfirmationPolicy 是**动作级**（非阶段级），阶段把关需编排层实现；引擎级等待是进程内状态，数天挂起需编排层持久化 |
| #5 观测 | TraceEvent 可直接入 Langfuse；建议 span 树；观测事件也 Claim Check | Laminar(OTel) 原生，OTLP 指向 Langfuse 端点即可；编排层埋点是应用层职责 |

## 四、引擎评估

### Temporal
- 强项：断点续跑原生（worker 无状态可 kill/重启）；防双跑原生（WorkflowId 唯一+显式 REJECT）；人工把关零资源挂起（Signal 可等数天）；事件历史=天然审计/回放凭证；门禁/执行语义分离自然；SDK 成熟多语言
- 弱项：Workflows-as-Code 确定性约束（禁 I/O/随机/真实时钟）；活动 at-least-once 需幂等；防双跑非默认（易踩坑）；**不提供 agent 执行/沙箱**（需编排层接工具层）；事件历史增长需裁剪（ContinueAsNew）
- 六阶段适配度：**高**（编排可靠性由引擎托管）

### OpenHands
- 强项：append-only 事件流=审计+续跑底座；hooks 与 Claude Code 契约同构（门禁直接可用）；ConfirmationPolicy 动作级确认开箱；**原生 OTel 观测**（可直接导 Langfuse）；**沙箱/工具集开箱**；单进程 SDK 可嵌入编排层
- 弱项：**无 run 级幂等/防双跑**（需自建锁+守卫）；**run 级断点续跑需编排层自建**状态恢复；**阶段级人工把关无零资源挂起**（数天挂起需编排层持久化）；L1/L2 门禁无内置；事件 ID 格式约束；版本演进快组件拆分多（需锁版本）；Langfuse 非原生（走 OTLP）
- 六阶段适配度：AI 驱动阶段（开发/测试/文档）**高**；人机阶段**中**（价值在门禁/审计）；状态机/挂起/防双跑/续跑状态 = 编排层必建

## 五、引擎定案建议

### 核心对比（决定性差异）

| 维度 | Temporal | OpenHands | 对本项目的权重 |
|---|---|---|---|
| 断点续跑 | **原生**（durable execution） | 自建状态恢复 | 高（F-1203 节点级重跑） |
| 防双跑 | **原生**（WorkflowId+REJECT） | 自建锁/租约 | 高（N-02 任务防双跑） |
| 人工把关挂起 | **原生零资源**（Signal 等数天） | 进程内等待，需持久化 | 中高（F-505/506） |
| agent 执行/沙箱 | ❌ 无（需编排层接工具层） | ✅ 开箱 | 中（工具层可用 Claude Code 补） |
| 事件回放/审计 | ✅ 事件历史 | ✅ 事件流（更强） | 高（F-1201~1204） |
| 门禁挂载 | ✅ Activity 内联/回调 | ✅ hooks（形态更多，与 Claude Code 同构） | 高 |
| OTel 观测 | 需编排层上报 | ✅ 原生 | 中（编排层埋点都要做） |
| 确定性约束 | 有（Workflows-as-Code 学习成本） | 无 | 中 |

### 建议：**Temporal 为执行引擎（编排运行时底座）+ OpenHands 作工具层执行体（互补）**

理由：
1. **编排层最看重的三项可靠性**（断点续跑/防双跑/人工挂起零资源）Temporal 全原生，OpenHands 全需自建——这三项正是"自建编排层"路线下**不该自建的地基**（自建反而违背"通用能力外购"原则）
2. **OpenHands 的强项（agent 执行/沙箱/hooks/OTel）恰恰是工具层职责**——AI agent 执行体本来就要接工具层（Claude Code/Codex），OpenHands 可作为其中一个执行体接入，与 Temporal 不冲突
3. 两份 PoC 的接缝发现互补：Temporal 暴露的坑（防双跑默认策略、人工节点状态恢复）是配置/状态机语义问题，可在编排层封装修复；OpenHands 的 adapter 经验（确定性 ID/Claim Check）同样适用于 Temporal 编排
4. 分层架构清晰：**Temporal 管"跑得可靠"，OpenHands（或 Claude Code）管"agent 干得动"**，编排层 SK-06 只管六阶段语义

**备选**：若团队倾向单一引擎、接受自建地基 → 纯 OpenHands 路线也可行（首期 AI 驱动阶段足够），代价是断点续跑/防双跑/挂起三项自建工作量。

## 六、下一步

- [ ] **引擎定案**（建议：Temporal 编排底座 + OpenHands 工具层执行体互补）→ 用户确认
- [ ] 更新 WBS 4.2 选型说明 + ADR 落盘
- [ ] 接缝设计 v0.2 → v0.3：纳入两份 PoC 的契约调整（StageState.failure、幂等约定、evidenceRef、F-503 语义统一、人工节点状态恢复、轮询上限、span 树等）
- [ ] 完整架构设计
