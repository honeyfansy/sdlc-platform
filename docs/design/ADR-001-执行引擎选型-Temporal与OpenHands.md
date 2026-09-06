# ADR-001 — 执行引擎选型：Temporal 与 OpenHands

- **状态**：Accepted（已接受）
- **日期**：2026-08-27
- **决策主体**：ai-dlc-l2 项目组（编排层 SK-06 相关决策链）
- **关联文档**：`PoC对比汇总-引擎选型.md`、`poc-temporal/PoC报告.md`、`poc-openhands/PoC报告.md`、`接缝设计-编排层与引擎契约-v0.3.md`（v0.2 历史基线：`archived/接缝设计-编排层与引擎契约-v0.2-历史基线.md`）、`需求文档-ai-dlc-l2打包项目-v1.md` §1.4、`WBS研发版-ai-dlc-l2打包项目.md` §4.2

---

## 一、背景（Context）

ai-dlc-l2（Agentic DLC Level 2）采用"**自建编排层 + 可靠执行引擎**"路线：编排层（SK-06）自研六阶段状态机 / 阶段流转 / 门禁编排 / 打回回流，需要一个**外购的执行运行时底座**来托管持久化、重试、断点续跑、事件历史等可靠性地基（"通用能力外购"原则）。

选型过程（三步收敛）：

1. **8 平台调研**（Multica / Paperclip / OpenHands / Dify / Langfuse / Temporal / Symphony / n8n 等，24 个 subagent 并行调研，汇总于 `平台调研汇总-20260826.md`）：结论为**无现成"六阶段 AI 流程平台"，全是零件** → 自建路线得到验证；同时发现许可/付费墙风险（Multica/Dify/n8n 非纯 OSI 开源或附加条款），定下纯 OSI 开源路线。
2. **接缝设计**（`archived/接缝设计-编排层与引擎契约-v0.2-历史基线.md`）：定义编排层与引擎之间的 5 项接缝契约（#1 执行单元 / #2 产物契约 / #3 门禁挂载 / #4 人工把关 / #5 观测），作为引擎适配性的验证基准。
3. **两份引擎 PoC 并行**（各 1 个 subagent，均落盘报告）：
   - **Temporal PoC**（`poc-temporal/PoC报告.md`）：**8/9 项 ✅ / 0 ❌ / 1 ⚠️**（唯一 ⚠️ = Langfuse 真实服务未起，属环境限制，非引擎能力问题）。
   - **OpenHands PoC**（`poc-openhands/PoC报告.md`）：**17/17 项 ✅**（SDK v1.43.1 进程内运行级验证 + 官方源码行号佐证）。

## 二、决策（Decision）

**Temporal 为执行引擎（编排运行时底座）+ OpenHands 作工具层执行体（互补）。**

- **Temporal 承担编排层"跑得可靠"的职责**：六阶段流程建模为单个 Workflow + 每阶段 Activity；断点续跑（durable execution，worker 无状态可 kill/重启）、防双跑（WorkflowId 唯一 + 显式 `REJECT_DUPLICATE`）、人工把关零资源挂起（Signal 等待，可等数天）、事件历史（天然审计/回放凭证）全部由引擎原生托管。
- **OpenHands 作为工具层执行体之一接入**：agent 执行 / 沙箱 / 事件流（append-only 审计底座）/ hooks 门禁（与 Claude Code 契约同构）/ 原生 OTel 观测，与 Temporal 互补而非替代；工具层 AI agent 执行体（Claude Code / Codex / DeepSeek / OpenHands）按阶段需求可插拔接入。
- **编排层 SK-06 职责不变**：只关心六阶段语义（状态机 / 流转 / 门禁 / 打回 / 回流），可靠执行由 Temporal 托管。

## 三、备选方案与否决理由（Alternatives Considered）

| 备选方案 | 否决理由 |
|---|---|
| **纯 Temporal**（单一引擎，无 agent 沙箱） | Temporal 是"执行底座"，**不提供 agent 执行/沙箱**（PoC 弱项确认）；AI agent 执行体仍须由工具层提供，无法自足；且其强项（编排可靠性）与 OpenHands 强项（agent 执行）不冲突，无需二选一 |
| **纯 OpenHands**（单一引擎，接受自建地基） | 断点续跑（run 级状态恢复）、防双跑（锁/租约/状态守卫）、阶段级人工挂起（进程内等待，数天需持久化）**三项地基全需自建**——违背"自建编排层路线下不该自建地基"原则；六阶段状态机也非其职责 |
| **Multica / Dify / n8n**（管理/工作流平台） | 许可/付费墙风险（非纯 OSI 开源或附加条款）；无现成六阶段流程平台，均为零件；本轮调研降级为设计参照 |
| **Paperclip** | 任务模型不建模"阶段/产物"契约，深度改造 = fork ≈ 半自研（唯一真实风险点）；降级为设计参照 |

## 四、理由（决策依据）

1. **编排层最看重的三项可靠性 Temporal 全原生、OpenHands 全需自建**：断点续跑（H3）、防双跑、人工挂起零资源——这三项正是自建编排层路线下"**不该自建的地基**"（见 `PoC对比汇总-引擎选型.md` §五 核心对比表）。
2. **OpenHands 的强项恰是工具层职责**：agent 执行 / 沙箱 / hooks / OTel 观测属于工具层，AI agent 执行体本来就要接工具层（Claude Code/Codex），OpenHands 可作为其中一个执行体接入，与 Temporal 不冲突。
3. **接缝契约在两者上均有映射**：#1~#5 接缝契约在 Temporal 与 OpenHands 上全部验证通过；两份 PoC 的接缝发现**互补**——Temporal 暴露的坑（防双跑默认策略 `ALLOW_DUPLICATE`、人工节点状态恢复 bug）是配置/状态机语义问题，可在编排层封装修复；OpenHands 的 adapter 经验（确定性 conversation_id / Claim Check / 事件 ID 格式）同样适用于 Temporal 编排。
4. **PoC 证据**：Temporal **8/9 ✅**（唯一 ⚠️ 为环境限制）、OpenHands **17/17 ✅**。
5. **分层架构清晰**：**Temporal 管"跑得可靠"，OpenHands（或 Claude Code）管"agent 干得动"，编排层 SK-06 只管六阶段语义**——与 `需求文档` §1.4 标准三层架构（应用层/编排层/工具层 + 执行运行时底座）一致。

## 五、后果（Consequences）

### 正面影响（Positive）

- 断点续跑 / 防双跑 / 人工挂起零资源由引擎原生托管，编排层无需自建可靠性地基。
- 工具层执行体可插拔：OpenHands / Claude Code / Codex 按阶段需求接入，不锁死单一 agent。
- 事件历史 = 天然审计/回放凭证，直接支撑 Traceability 与执行记录需求（F-1201~F-1204）。
- 门禁语义与执行语义分离自然（`GATE_BLOCKED` 状态返回不触发 Temporal 自动重试）。

### 代价 / 需跟进（Negative / Trade-offs）

- **Temporal 侧**：Workflows-as-Code 确定性约束（workflow 内禁 I/O/随机/真实时钟，编排层需遵守）；活动 at-least-once 需阶段活动幂等（同 artifactId 覆盖写 + checksum 约定）；防双跑须显式配置 `REJECT_DUPLICATE`（默认 `ALLOW_DUPLICATE` 易踩坑）；事件历史增长需裁剪（ContinueAsNew + 引用式存储）。
- **OpenHands 侧**：作为工具层执行体接入需自研 adapter（编排层契约 ↔ OpenHands 对象模型翻译层）；版本演进快、组件拆分多，需锁定版本（本次基于 SDK v1.43.1）。
- **编排层职责边界**：**不提供 agent 沙箱，由工具层补**（OpenHands / Claude Code 执行体自带沙箱）；StageState 补 `failure` 字段、人工节点状态恢复、F-503"打回"语义统一等接缝调整在 v0.3 落实。
- **后续跟进项**：接缝设计 v0.3（纳入两份 PoC 契约调整）、Langfuse 真实服务接入验证、正式审批流粒度确认。

## 六、相关文件索引（References）

| 文件 | 说明 |
|---|---|
| `PoC对比汇总-引擎选型.md` | 两份 PoC 对比定案稿（§五 引擎定案建议） |
| `poc-temporal/PoC报告.md` | Temporal PoC（8/9 ✅，35 条结构化证据） |
| `poc-openhands/PoC报告.md` | OpenHands PoC（17/17 ✅，17 项 + 官方源码佐证） |
| `archived/接缝设计-编排层与引擎契约-v0.2-历史基线.md` | 接缝契约 v0.2（验证基准，已归档为历史基线；当前有效版本为 v0.3） |
| `需求文档-ai-dlc-l2打包项目-v1.md` §1.4 | 标准三层架构（应用层/编排层/工具层 + 执行运行时底座） |
| `WBS研发版-ai-dlc-l2打包项目.md` §4.2 | 任务运行与监控（本 ADR 已更新其选型说明） |
| `会话恢复记录-20260826-平台选型分析.md` | 选型过程与决策沿革（含"引擎定案正式落盘"小节） |
