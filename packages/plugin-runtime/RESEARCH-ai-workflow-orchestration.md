# AI 工作流编排系统调研 — 阶段回退/产物血缘/hook/agent 配置的标准做法

> 调研对象：LangGraph、Temporal、MetaGPT、ChatDev 2.0、CrewAI、AutoGen(0.7.5)、OpenHands(agent-server 契约)、Dify、n8n、Airflow/Prefect（补充）。
> 方法：git 浅克隆源码 + curl 官方文档，行号核实。完整笔记在 `/tmp/ai-workflow-research-notes.md`（临时，已整合到本文）。

## 结论速览（对我们平台最有借鉴价值的 5 点）

1. **回退用「有环图 + 条件边」**（LangGraph/ChatDev 2.0 式），比「逐阶段回退」或「回退点字段」更本质；配 `recursion_limit`/`max_iterations` 防死循环。
2. **断点续跑用 checkpoint/event store**（LangGraph `thread_id` / OpenHands `conversation_id`），配合 `.status`/`pipeline.json` 契约即可实现。
3. **产物血缘用「消息传引用 + 产物落盘带 dependencies + sha256 登记」**（MetaGPT ProjectRepo / ChatDev WorkspaceArtifactHook / OpenHands llm_response_id）。
4. **门禁用「before/after 回调 + 可阻断 hook 事件」**（CrewAI 回调 / OpenHands HookExecutionEvent），正好映射 L1/L2/L3 三层门禁。
5. **阶段配置全部下沉为 YAML/JSON**（ChatDev 2.0 全流程 YAML / CrewAI agents.yaml / Dify DSL / OpenHands SKILL.md）；prompt、model、工具、门禁、重试都声明式，反面教材是 MetaGPT 类内硬编码。

---

## Q1 阶段回退（"测试失败 → 回开发，跳过 code review"）

**主流做法 = 三种可组合表达：**

| 方案 | 机制 | 代表 |
|---|---|---|
| A. 有环图 + 条件边 | 图非严格 DAG，条件函数决定下一节点，边可指回任意节点 | LangGraph、AutoGen GraphFlow、CrewAI Flow、ChatDev 2.0、n8n |
| B. checkpoint 恢复 + HITL | 每步持久化全量状态，失败/人工打断后从断点续跑 | LangGraph、OpenHands、n8n |
| C. 重试 + 补偿（Saga） | 无「跳回」概念，声明式 RetryPolicy 重试 + LIFO 逆序幂等补偿 | Temporal |

**关键佐证：**
- LangGraph `add_conditional_edges` + `Command(goto=...)` + 环 + `recursion_limit`；`interrupt()` + checkpointer + `thread_id` 续跑。
- ChatDev 2.0 YAML 图回边 + `Loop Gate` + `loop_counter.max_iterations`。
- AutoGen `DiGraphEdge.condition`（无条件环直接报错 "Cycle detected without exit condition"）。
- Temporal：`retryPolicy` + Saga `compensations.unshift()` LIFO 逆序 + `continueAsNew`；**文档明确无内建「回退到某步骤」**。

**结论：** 「逐阶段回退」「回退阶段点（rejectToStepKey）」本质上都是「有环图条件边」的特例。没有单一完美方案，业界是**有环图 + checkpoint + Saga 补偿**三者按需组合。

## Q2 产物/数据在步骤间传递（血缘）

**主流做法 = 三类可混合：**

| 方案 | 机制 | 代表 |
|---|---|---|
| A. 共享可变状态 | TypedDict state + reducer 归并 + checkpoint 持久化 | LangGraph、ChatDev graph_context、MetaGPT ProjectRepo |
| B. 消息/事件总线 | Message 路由（cause_by/sent_from/send_to）、topic pub/sub | MetaGPT、AutoGen、OpenHands BaseEvent |
| C. 数据流图/变量表 | 变量符号表 `{{#nodeId.output#}}`、items JSON 流 | Dify、n8n、CrewAI Task.context |

**「最终反馈聚合 + 中间产物单独查」标准答案：**
- 聚合 = CrewOutput(tasks_output) / TaskResult / 最终消息快照；
- 单独查 = checkpoint / event store / 产物注册表（OpenHands `/events/search` 游标分页、ChatDev WorkspaceArtifact(sha256)、MetaGPT ProjectRepo(dependencies)）。

## Q3 hook / 前置后置（门禁、规范检查）

**主流做法 = 四类：**

| 方案 | 机制 | 代表 |
|---|---|---|
| A. 生命周期回调/中间件 | 节点执行前后注入确定性逻辑 | LangGraph pre/post_model_hook、CrewAI before/after_kickoff + InterceptionPoint、AutoGen InterventionHandler、Temporal Interceptor |
| B. 显式门禁事件/节点 | 可阻断 hook + 人工节点 | OpenHands HookExecutionEvent(PreToolUse/PostToolUse + blocked) + 三段式门禁、ChatDev human 节点、Temporal Update Validator |
| C. 输出守门 guardrail | 执行后判定 | CrewAI Task.guardrail、MetaGPT PASS/FAIL / LGTM/LBTM |
| D. 平台级错误处理 | 节点级 retry + 错误分支 | Dify、n8n Error Trigger |

**反面案例：MetaGPT 无执行前钩子（只有后置判定）——即「塞进 agent 自己实现」的坏味道。**

## Q4 agent / 提示词 / 工具 可配置化

**声明式已是标配：**

| 方案 | 机制 | 代表 |
|---|---|---|
| A. 代码声明式 API | 参数化 create_react_agent / Settings | LangGraph、OpenHands、AutoGen ComponentModel |
| B. 外部 YAML/JSON | 全流程 YAML / agents.yaml / DSL | ChatDev 2.0、CrewAI、Dify、n8n |
| C. 技能/插件声明 | SKILL.md frontmatter + 作用域 | OpenHands |

**反面案例：MetaGPT prompt/tools 类内硬编码（仅 LLM 覆盖走 yaml）。**

---

## 横向对比表

| 维度 | LangGraph | Temporal | MetaGPT | ChatDev 2.0 | CrewAI | AutoGen | OpenHands | Dify | n8n |
|---|---|---|---|---|---|---|---|---|---|
| 回退/循环 | 有环图+条件边+checkpoint | retry+Saga 补偿（无跳回） | send_to 回退+轮次上限 | YAML 回边+Loop Gate+max_iterations | Flow @router/@listen+retry | 条件边+Swarm+max_turns | 状态机+event store resume | DAG 不可回跳；Loop 节点 | 回边+IF 循环+断点续跑 |
| 状态传递 | 共享 state+checkpoint | Payload+Signal+Memo | Message+ProjectRepo | graph_context+WorkspaceArtifact(sha256) | Task.context 聚合 | topic+TaskResult | BaseEvent+conversation 链 | 变量符号表 | items JSON 流 |
| 钩子/门禁 | pre/post_model_hook | Interceptor+Update Validator | 无前置钩子（反面） | hooks before/after+human 节点 | kickoff/task callback+guardrail | InterventionHandler | HookExecutionEvent+blocked | 无通用钩子 | Error Trigger |
| agent 配置 | 参数声明 | Worker+Dynamic Handler | 类内硬编码（反面） | 全流程 YAML | agents.yaml/tasks.yaml | ComponentModel JSON | Settings+SKILL.md | DSL+LLM 节点 | AI Agent 节点+JSON |

---

## 对我们平台的映射（已落地 / 待契约变更）

| 问题 | 业界标准 | 我们已落地（Cordis seam） | 待 contracts 契约变更 |
|---|---|---|---|
| 阶段回退 | 有环图+条件边 | `rejectToStepKey`（stage-orchestration seam） | `stage-node` 加 `rejectToStepKey` |
| 产物血缘 | 消息传引用+落盘带 dependencies+sha256 | `based_on` + Claim Check（现有） | 阶段合并产物粒度明确 |
| 门禁/规范 | before/after 回调+可阻断 hook | `prevHooks/postHooks` + `runPostHooks`（覆盖率/lint 可阻断）+ dev-profile checkLint(eslint) | `stage-config` 加 `hooks`（prev/post） |
| agent/prompt | YAML/JSON 声明式 | `dev-profile`（语言/lint/单测/覆盖率）+ `agent`/`promptRef`（stage-orchestration） | `stage-config` 加 `agent`/`prompt` |

**下一步契约变更（单一事实源 + 三端生成链，需谨慎单独做）：**
1. `stage-node.schema.json` 加 `rejectToStepKey`；
2. `stage-config.schema.json` 加 `hooks`（prev/post）、`agent`、`prompt`；
3. 三端生成链重新生成（TS 类型 + ajv 校验 + Python generated.py）；
4. orc-flow 的 request-changes 语义升级为「按 rejectToStepKey 回退」。
