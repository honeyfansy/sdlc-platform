# OpenHands 调研报告：产品定位与核心能力

> 视角：产品定位与核心能力 | 调研方式：官方文档（docs.openhands.dev 全站 llms.txt + 27 个关键页面）+ GitHub 源码仓库 + arxiv 技术报告
> 注意：本会话的 web_search 工具持续返回认证错误（api key invalid），已改为直接抓取官方文档/仓库（证据更强），特此说明。

## 0. 一句话结论（必须先看）

OpenHands（前身 OpenDevin）**已经不是一个"AI 软件工程师 agent"，而是一个"自托管 agent 控制平面"**：它以开源 MIT 的 **Agent Canvas（浏览器控制中心）+ Software Agent SDK（执行引擎）+ Automation Server（调度）** 三件套为核心，既能驱动自家 agent，也能通过 ACP 协议统一驱动 Claude Code / Codex / Gemini CLI 等外部 agent，后端可弹性切换到 Local / Docker / K8s / VM / Modal / Cloud。**它几乎覆盖了我们需求清单 18 项中的 15 项以上**（以"机制/组件"形态而非"开箱即用的团队平台"形态），最大缺口是**开源版没有多用户组织/RBAC/SSO/管理看板**（这些在商业版 Enterprise/Cloud）。

---

## 1. 产品定位：是什么、能做什么、怎么做到的

### 1.1 官方自我定位（2026 年现状，V1 代际）

- **GitHub 主仓库（85,083 stars）**：`OpenHands/OpenHands`（原 All-Hands-AI/OpenHands，org 已改名），README 顶部定位为：
  > "**Agent Canvas — The self-hosted developer control center for coding agents and automations.** Run OpenHands, Claude Code, Codex, Gemini, or any ACP-compatible agent across local, remote, cloud backends."（自托管开发者控制中心：可跨本地/远程/云端后端运行 OpenHands、Claude Code、Codex、Gemini 或任意 ACP 兼容 agent）
- **文档站**（docs.openhands.dev）明确按 V1/V0 分代："OpenHands documentation (V1). Legacy V0 docs pages are intentionally excluded." —— V0 是经典单体 agent（CodeActAgent + Docker GUI + openhands serve），V1 是 SDK 化多仓库架构。
- **SDK 技术报告（arxiv 2511.03690）**：《The OpenHands Software Agent SDK: Composable, Extensible Foundation for Production Agents》——定位为"生产级软件工程 agent 的可组合、可扩展基础"，并明确相对 OpenAI/Claude/Google SDK 的差异点：**原生沙箱执行、生命周期控制、模型无关多 LLM 路由、内置安全分析**；生产数据显示 V1 相比 V0 系统归因故障大幅下降，事件溯源开销可忽略。

### 1.2 多仓库架构（怎么做到的）

| 仓库 | 职责 |
|---|---|
| `OpenHands/OpenHands` | Agent Canvas：React 浏览器控制中心（对话/文件/终端/模型配置/后端/自动化） |
| `OpenHands/software-agent-sdk` | 权威执行层：Python SDK + Agent Server（REST/WebSocket）、agents、tools、conversations、workspaces、**events** |
| `OpenHands/typescript-client` | 浏览器端 TS 客户端（镜像 Agent Server API） |
| `OpenHands/automation` | Automation Server：cron 调度 + webhook 事件 + run history + 分发 + 沙箱生命周期 |
| `OpenHands/extensions` | 公共 skills/plugins/automations 注册表（含 npm 目录包） |
| `OpenHands/OpenHands-CLI` | **已停止维护**，官方推荐改用 Agent Canvas |
| `OpenHands/sandbox-server` | 社区驱动的独立 API + 沙箱控制平面 |
| `OpenHands/benchmarks` | 评测基准（eval harness 配套） |

组件关系：**浏览器 → Agent Canvas → 选中后端（Agent Server）→ workspace/sandbox**；Agent Server 拥有对话/事件/配置/密钥状态，Automation Server 拥有自动化定义/调度/运行历史，状态归后端不归浏览器。

### 1.3 核心运行模型（关键机制）

1. **事件溯源**：一切执行（消息、工具调用、观察、用户拒绝、暂停、上下文压缩）都是不可变、追加式、Pydantic 类型化事件（`Event.source` 区分 user/agent/environment，与 LLM role 解耦）。事件日志既是 agent 记忆，也是所有辅助服务（持久化/卡死检测/可视化/密钥）的只读集成点。
2. **Conversation 生命周期**：本地（LocalConversation 进程内）与远程（RemoteConversation 经 Agent Server HTTP/WebSocket，容器隔离）同一 API；支持 pause/resume、fork 分支、持久化自动保存/恢复、`launch_child_conversation`（git worktree 隔离）、结构化输出、并行工具执行（实验性 `tool_concurrency_limit`）。
3. **Workspace 抽象**：LocalWorkspace / DockerWorkspace（自动起容器）/ RemoteAPIWorkspace（连远程 server），同一 agent 代码只换 workspace 类型即可切换部署模式；CommandResult 携带 exit_code/timeout/duration 结构化结果。
4. **双层 AI 评估**：
   - **Critic**（运行时）：LLM critic 对 agent 动作实时给出 0-1 成功概率分，低于 `success_threshold` 自动发 follow-up 回炉，直到达标或 `max_iterations` 耗尽（iterative refinement）。
   - **Goal Judge**（完成时）：`/goal` 命令用**独立 judge LLM** 审计完整转录，要求"可证明完成"（文件内容/命令输出/测试通过等权威证据），返回 `{score, complete, missing}`，missing 反馈给 agent 继续干；有可复用的 `judge_goal()` 内核可做 /status、stop hook、服务端点。
5. **Hook 生命周期**：PreToolUse / PostToolUse / UserPromptSubmit / Stop / SessionStart / SessionEnd；**exit 2 = 阻断**（与 Claude Code hook 契约兼容）；command（确定性）/ prompt（单次 LLM 判断）/ agent（带工具子 agent）三种执行模式。
6. **安全与审批**：Security Analyzer（LLM 给动作打 LOW/MEDIUM/HIGH/UNKNOWN 风险）+ Confirmation Policy（AlwaysConfirm / ConfirmRisky / NeverConfirm）；拒绝动作可带理由反馈给 agent 换方案；产生 `UserRejectObservation` 事件。
7. **自动化**：cron 定时 + GitHub 内置事件（pull_request/issues/issue_comment/push/release，JMESPath 过滤 + icontains/glob 扩展）+ 自定义 webhook（两阶段注册）；每次运行起全新沙箱、对话存档可回看可续跑；run history 持久化。
8. **Skills 体系**：`SKILL.md` 文件式技能（YAML frontmatter，AgentSkills 渐进式披露标准），关键字触发、**路径触发规则（glob 确定性注入，不靠模型自觉）**、AGENTS.md/CLAUDE.md 自动加载、插件市场；`system_prompt_filename` 可用 Jinja2 完全替换系统提示词。
9. **可观测/指标**：内置 OpenTelemetry 追踪（Laminar / MLflow / Honeycomb / 任意 OTLP；浏览器会话 rrweb 回放）；LLM 级指标（token 分项 prompt/completion/cache/reasoning、成本、延迟）；**LLM Registry 按 `usage_id` 分账**，conversation 级 `get_combined_metrics()` 聚合 agent/condenser/judge/security-analyzer 各自成本。
10. **Stuck Detector（卡死检测）**：实时滑窗模式匹配 5 类卡死——重复动作-观察（4+）、重复动作-错误（3+）、agent 独白（3+）、ping-pong 交替（6+）、上下文窗口错误——自动中止防止空转烧钱。
11. **持久记忆**：两 tier Markdown（用户级 `~/.openhands/memory/` + 项目级），会话开始时注入 system prompt 的 `<MEMORY_CONTEXT>` 块，agent 自己维护文件。
12. **模型无关**：LiteLLM 全家桶（Anthropic/OpenAI/Gemini/Vertex/Bedrock/Azure/OpenRouter/Groq/Moonshot/本地 Ollama/LM Studio/vLLM/SGLang）；LLM Profiles 会话中切换；可扩展 Router（如 MultimodalRouter 按文本/多模态路由）；Agent Server 还暴露 **OpenAI 兼容 `/v1/chat/completions` 端点**。

---

## 2. 官方文档/源码/案例证据（关键 URL）

**定位/架构**
- https://github.com/OpenHands/OpenHands （Agent Canvas，85k stars，MIT）
- https://docs.openhands.dev/openhands/usage/agent-canvas/overview
- https://docs.openhands.dev/openhands/usage/agent-canvas/architecture
- https://docs.openhands.dev/openhands/usage/essential-guidelines/sdlc-integration （官方 SDLC 集成指南：规划/开发/测试/评审/部署/CI-CD + 质量门禁 yaml 示例）
- https://docs.openhands.dev/llms.txt （V1 全站文档索引）

**执行/事件/沙箱**
- https://docs.openhands.dev/sdk/arch/events （追加式事件日志、UserRejectObservation、CondensationSummaryEvent）
- https://docs.openhands.dev/sdk/arch/conversation （事件溯源存储、Stuck Detection、可视化、persistence）
- https://docs.openhands.dev/sdk/arch/workspace （Local/Docker/RemoteAPI workspace）
- https://docs.openhands.dev/openhands/usage/agent-canvas/backends 、backend-setup/{docker,kubernetes,modal,vm,remote,cloud}

**门禁/评估/审批**
- https://docs.openhands.dev/sdk/guides/hooks （exit 2 阻断契约，command/prompt/agent 三模式）
- https://docs.openhands.dev/sdk/guides/critic （critic 评分 + iterative refinement）
- https://docs.openhands.dev/sdk/guides/convo-goal （judge LLM 可证明完成闭环）
- https://docs.openhands.dev/sdk/guides/security （Security Analyzer + Confirmation Policy）
- https://docs.openhands.dev/sdk/guides/agent-stuck-detector （5 类卡死模式）
- https://arxiv.org/abs/2603.03800 （critic 技术报告：A Rubric-Supervised Critic from Sparse Real-World Outcomes）

**扩展/记忆/技能**
- https://docs.openhands.dev/sdk/guides/skill （关键字触发 + 路径触发规则 + 渐进式披露）
- https://docs.openhands.dev/sdk/guides/persistent-memory （两 tier Markdown 记忆）
- https://docs.openhands.dev/sdk/guides/task-tool-set （子 agent 委派/可 resume）
- https://docs.openhands.dev/openhands/usage/agent-canvas/acp-agents （ACP 外部 agent）
- https://docs.openhands.dev/openhands/usage/agent-canvas/conversations （分支 + child conversations + worktree）

**自动化/集成/运维**
- https://docs.openhands.dev/openhands/usage/automations/overview 、/event-automations
- https://docs.openhands.dev/openhands/usage/use-cases/code-review 、/qa-changes （QA agent 实际运行软件验证，Layer 2 Verification Stack）
- https://docs.openhands.dev/sdk/guides/observability 、/metrics
- https://docs.openhands.dev/overview/skills/monitoring （技能性能监控方法论：logging→evaluating→dashboarding→aggregating）
- https://docs.openhands.dev/openhands/usage/developers/evaluation-harness （自定义 benchmark 接入：EvalMetadata/EvalOutput/run_evaluation）
- https://docs.openhands.dev/enterprise/analytics 、/enterprise-vs-oss

**技术/背书**
- https://arxiv.org/abs/2511.03690 （SDK 技术报告；SWE-bench Verified 77.6 徽标）
- https://openhands.dev/blog/sota-on-swe-bench-verified-with-inference-time-scaling-and-critic-model
- SDK README 背书：TikTok / VMware / Roche / Amazon / Netflix / C3 AI

---

## 3. 与需求清单的贴合点与错位点

### 贴合点（机制级，多数可"拿来即用"）

| 需求 | OpenHands 对应物 |
|---|---|
| 5 三层质量门禁 | Hooks（L1 脚本式/确定性）+ Security Analyzer 与规则（L2）+ Critic/Judge LLM（L3），三层齐备且语义清晰 |
| 6 人工审批节点 | Confirmation Policy（AlwaysConfirm/ConfirmRisky）+ WAITING_FOR_CONFIRMATION 状态 + reject_pending_actions(带理由) + UserRejectObservation 事件 |
| 16 输入异常处理（打回） | Critic 低于阈值自动回炉；拒绝带理由提示换方案；Stop hook 可拦截"未达标就结束" |
| 8 日志分析与指标 | OTEL 追踪 + Laminar（trace 树/信号分类）+ token/成本/延迟分项指标 + automation run history |
| 9 自动优化 | skills/monitoring 的 LLM-as-judge 评估 + prompt/模型对比 + eval harness（自定义 benchmark）+ LLM Registry 分账 + 模型路由 |
| 10 知识库写回 | Persistent Memory（两 tier Markdown，agent 自维护，可 git 化，人工确认后可归档） |
| 11 通知 | Automations 可 post Slack / 建 GitHub issue / 自定义 webhook；但无内置 IM/邮件通知中心 |
| 12 工具联动 | GitHub/GitLab/Bitbucket 内置；Jira Cloud 已支持、Jira Data Center/Linear 预告；其余走 MCP/自定义 webhook（禅道/Confluence 需自接 MCP） |
| 14 单流程多任务并行 | TaskToolSet 子 agent 委派 + launch_child_conversation（worktree 隔离）+ 并行工具执行（实验性） |
| 15 弹性沙箱 | Docker / K8s（Helm）/ Modal / VM / Cloud 后端齐备，同一代码换 workspace 即切换 |
| 17 扩展性 | Hooks + Skills + Plugins + 自定义 Tools + MCP + 自定义 agent + 自定义系统提示词模板 |
| 18 执行轨迹/回放 | 追加式事件日志（审计地基）+ Visualizer 执行图 + Laminar 会话/浏览器 rrweb 回放 + OTEL 追踪 |
| 3/4 阶段产物 | Workspace 文件操作 + 人工确认钩子 + skills 承载各阶段规范 |

### 错位点（需要自建或选商业版）

1. **需求 1（内部平台、团队直接用）**：开源版**无多用户组织/RBAC/SSO/审计控制台**（enterprise-vs-oss 表明确：AuthN/AuthZ、RBAC、multi-user orgs 仅 Cloud/Enterprise）。OSS 是"引擎 + 控制面"，要变成"团队平台"需自建用户/权限层，或采购 Enterprise（Keycloak、SAML、预算管控、Laminar 可观测、插件市场）。
2. **需求 7（管理层看板）**：无内置进度/指标/健康度看板 UI，需 Laminar 建 SQL 查询与 dashboard，或自建。
3. **需求 13（几十上百项目并行）**：OSS 定位单机/单后端；"Scalable, always-on agents" 标注为 Cloud/Enterprise；K8s 多副本/队列需自行建设（有 Deferred Init/Warm-Pool 机制可参考）。
4. **需求 2（六阶段流程）**：OpenHands 无"阶段/门禁/审批流"业务概念，需用 skills + automations + 自研编排把六阶段模型"长"在其上（其 skill/skill 监控机制恰好是承载点）。
5. **前三个阶段人工上传产物 + 规范检查**：无现成应用层，需基于文件操作 + hooks 自建。
6. **需求 11 的 IM/邮件通知中心**：无内置，需挂 hooks/webhook 自建。
7. **SDLC 文档中部分命令是示意性的**（如 `openhands review --quick`），真实落地要以 SDK 示例与 plugins（pr-review/qa-changes）为准。

---

## 4.【重点】我们没想到的能力、视角与设计思路

1. **产品已从"单 agent"彻底转型为"agent 控制平面"（Agent Canvas + 多仓库架构）**——我们调研的"OpenHands"今天是一套可统一驱动 OpenHands/Claude Code/Codex/Gemini 的控制中心。启示：我们的六阶段平台不必绑定单一 agent 引擎，可用 ACP 协议做"厂商无关编排层"，把团队已有工具全部纳管。
2. **Stuck Detector：行为质量监控是"运行时内置能力"，不是事后分析**——5 类卡死模式（重复动作/重复错误/独白/ping-pong/上下文窗口错误）实时检测并自动中止，与我们的 BHS 行为健康分几乎同构。我们应把 BHS 做成运行时拦截而非事后统计。
3. **双层 AI 评估架构（Critic 运行时 + Judge 完成时）**——"agent 说完成了不算，独立 judge 看到 pytest 绿了才算"，且 critic 低于阈值自动回炉。比我们设想的 L3 一次性 AI 评估更成熟，可直接作为"开发→测试人工验证"前的自动预检层。
4. **事件溯源是"地基"而非"功能"**——消息/动作/观察/拒绝/暂停/压缩全部是不可变事件，持久化、卡死检测、可视化、密钥管理都是挂在事件流上的只读观察者。"事件流即集成点"，我们的执行轨迹/回放/审计按此设计能白拿断点续跑与可视化。
5. **LLM 分账是内建设计（usage_id + LLM Registry）**——agent/condenser/judge/security-analyzer 各自独立计量成本，模型 A/B 与成本归因天然成立。我们需求 9 的"模型 A/B"可直接复用此模式。
6. **Path-Triggered Rules（路径触发规则）**——按 glob 路径确定性注入规范（如 Claude Code rules），不依赖模型自觉。我们的"阶段产物规范检查"可以"铁定挂载"到对应文件/目录，而不是靠提示词碰运气。
7. **Persistent Memory 用 Markdown 文件、由 agent 自维护**——知识库不必是向量库；两 tier Markdown 自动注入 system prompt，轻量、可审查、可 git 版本化，与"人工确认后归档"的知识库写回需求天然契合。
8. **Hook 退出码契约（exit 2 = 阻断）**——与 Claude Code 兼容的门禁语义："Stop" hook 可在 agent 想结束时拦下（强制完成标准），比自研门禁接口更通用。
9. **对话是一等对象：fork 分支、child conversations（git worktree 隔离）、pause/resume**——多方案并行探索不污染主流程、断点续跑、子任务隔离有现成模式，正是我们"单流程多任务并行"和"多方案对比"需要的。
10. **技能性能监控方法论（logging→evaluating→dashboarding→aggregating）**——LLM-as-judge 评估"结果指标"（如建议采纳率），并明确警告不要用 LOC/token 等虚荣指标；再用推理模型聚合评估数据反哺改进技能。这是需求 9"自动优化"的完整闭环范式。
11. **ACP 外部 agent + OpenAI 兼容网关**——Agent Server 可被当作 OpenAI 兼容 LLM 网关被别的系统调用，也可把外部 agent CLI 纳管进统一控制面；既防厂商锁定，又能让我们的平台被现有 IDE/工具链复用。
12. **Browser session recording（rrweb 回放）与 QA"真实运行验证"（Layer 2 Verification Stack）**——QA 不只跑测试，而是"实际把软件跑起来、像用户一样操作（浏览器/CLI/API）并输出带证据的结构化报告"，对"开发→测试人工验证"节点是现成的高质量参照。
13. **Deferred Init / Warm-Pool 预启动**——面向并发场景的沙箱冷启动优化（pod 预热 + 运行时激活），几十上百项目并行时的工程细节。
14. **社区治理层面**：官方主动分代（V0 遗留文档整体剔除、CLI 停止维护并指引迁移），转型果断——选型时要按 V1 生态评估，不要被 V0 旧文档/旧教程误导。
