# CLI 执行体 Runner 设计与资源管理 — spec v1

- **状态**：Draft（待评审）
- **日期**：2026-09-01
- **决策主体**：ai-dlc-l2 项目组（SK-06 编排层 / SK-07 监控层相关）
- **关联文档**：`工具层执行体预设设计.md`、`ADR-001-执行引擎选型-Temporal与OpenHands.md`、`deploy/SCALING.md`、`docs/deployment-architecture.md`、`packages/sidecar/app/executor.py`

---

## 0. 背景与目标

在工具层（M-TOOL-01）新增 **Claude Code / Codex** 两个 AI 执行体，与现有 OpenHands 执行体并列、可插拔。核心诉求（本次头脑风暴收敛）：

1. **执行体可插拔**：`DLC_EXECUTOR` 从 `mock|openhands` 扩展到 `claude-code|codex`，编排层主链路不变。
2. **资源可管理**：Claude Code / Codex 是 CLI 型执行体，比 OpenHands 少了"Docker 容器天然隔离"这一层，资源管理必须由 runner 自身兜底。
3. **成本可归因**：LLM API key 必须按**团队**解析，不允许用户自由选择/跨团队串用，成本分摊到团队。

---

## 1. 已锁定决策（头脑风暴产出）

| # | 决策点 | 结论 |
|---|---|---|
| D1 | 运行模型 | **容器化**（复用 OpenHands Agent Server 模式：sidecar 只发 HTTP，隔离交给容器） |
| D2 | 容器拓扑 | **长驻 runner 服务**（每个执行体类型一个容器，HTTP API；非每 run 一个临时容器） |
| D3 | 首批范围 | **Claude Code + Codex 同时做**（一个通用 runner 镜像，`DLC_CLI` 选驱动） |

> **实现后记（2026-09-02）**：
> - **Claude Code 全链路已验证可用**（真实 CLI + 网关 + 真实工具调用 + 产物）；`--output-format` 已按 CLI v2.1.252 pin 为 `json`；base_url 经 `_anthropic_base_url()` 去 `/v1` 接线；超时默认调至 1800s。
> - **Codex 已搁置**：npm `@openai/codex` 最新稳定 0.152.1 的工具 schema 与 DeepSeek 不兼容（抓包证实 codex 发送 `namespace`(multi_agent_v1) / `custom`(apply_patch) / `tool_search` / `web_search` 等非 function 工具，DeepSeek 逐一拒绝 tools[N].type 400002）。cc-switch 的 model catalog 可去掉 multi_agent，但 apply_patch(custom) 是 codex 核心工具、禁用即挂。用户侧可工作的 codex 是 Codex.app v26.616 引擎（非 npm CLI、Linux 容器不可用）。出路：网关侧工具过滤 / 换支持 codex 工具 schema 的上游 / 等 codex-cli 兼容版本。
| D4 | 验证方式 | **真实 CLI**（不用 mock-cli）；单测资源路径用 shell 替身（`sleep`/`exit`/写文件） |
| D5 | 扩缩容 | **交运维既有规范**（本 spec 只保留"代码侧必须守住的单实例资源管理"，不重复造 HPA） |
| D6 | 会话亲和 LB | **K8s nginx-ingress + `upstream-hash-by: $http_x_dlc_conversation_id`**（社区版 ingress-nginx；本地联调单副本直连，不强制本地 LB） |

**真实 CLI 验证配置（临时，不进仓库）**：

```bash
# Claude Code（Anthropic 协议 → 网关）
ANTHROPIC_API_KEY=<临时验证 key>
ANTHROPIC_MODEL=deepseek-v4-flash#claude

# Codex（OpenAI 兼容 → 网关）
OPENAI_API_KEY=<网关虚拟 key 或临时 key>
OPENAI_BASE_URL=http://gateway:8787/v1
# model = deepseek-v4-flash#oai
```

⚠️ 网关别名 `deepseek-v4-flash#claude` / `deepseek-v4-flash#oai` 均已确认存在。

---

## 2. runner HTTP 契约（执行体无关）

**设计原则**：runner 不感知"上面是 Claude Code 还是 Codex"，只暴露"跑一个 CLI 任务"的干净接口；选哪个 CLI 由镜像内 env `DLC_CLI` 决定。一个镜像 `dlc-cli-runner`，部署成 `claude-code-runner` / `codex-runner` 两个 service。

### 2.1 端点（6 个）

| 方法 | 路径 | 作用 |
|---|---|---|
| POST | `/v1/runs` | 创建并启动一次 run |
| GET | `/v1/runs/{run_id}` | 轮询状态 |
| GET | `/v1/runs/{run_id}/result` | 取最终结果 |
| POST | `/v1/runs/{run_id}/cancel` | 取消（进程组 kill，资源回收） |
| GET | `/v1/health` | 健康检查（含 modelTemplate 断言 I-22） |
| GET | `/v1/metrics/in-flight` | 活跃 run 数（观测/给运维，非 HPA 实现） |

### 2.2 `POST /v1/runs` 请求体

```json
{
  "run_id": "3f2a...(=conversation_id)",
  "working_dir": "/workspace/3f2a...",
  "llm": { "model": "claude-sonnet-4-5", "base_url": "http://.../v1", "api_key": "..." },
  "prompt": "...",
  "limits": { "timeout_s": 600, "memory_mb": 4096, "max_output_bytes": 10485760 }
}
```

响应 `201 { "run_id": "...", "status": "queued" }`

### 2.3 语义（4 条）

1. **幂等**：`run_id` 由 sidecar 传入（= 确定性 conversation_id）。同 `run_id` 重复 POST **不重复 spawn**，返回已存在 run 状态。
2. **异步**：POST 立即返回 `queued`，sidecar 轮询 `GET /runs/{id}`。状态机 `queued → running → finished | failed | timeout | cancelled`。
3. **资源限制落到 `limits` 字段**：`timeout_s`（墙钟超时→SIGKILL 进程组）、`memory_mb`（`RLIMIT_AS`）、`max_output_bytes`（输出截断）。
4. **产物不在 runner 收**：runner 只在共享卷 `working_dir` 跑 CLI 写文件，回报 `status + exit_code + error_summary`（+ 可选 produced_files 清单）；**产物收集/checksum 只在 sidecar 一处**（复用现有 `_collect_artifacts`）。

### 2.4 鉴权与部署

- 鉴权：`X-Runner-API-Key` 头（env `DLC_RUNNER_API_KEY`，缺省 `dlc-dev-key`），与 OpenHands `X-Session-API-Key` 同构。
- 共享卷：`dlc_workspace_shared` 同挂 sidecar 与 runner（同路径 `/workspace`），`working_dir` 两侧一致。
- 部署：一个镜像 `dlc-cli-runner`，`DLC_CLI=claude|codex` 两个 service（compose 单副本 / k8s 多副本）。

---

## 3. 两个 CLI 驱动

**结构**：runner 内部 `CliDriver` 接口（build_command / build_env / parse_output），资源管理全在 runner core（与 CLI 无关）。

```
dlc-cli-runner 镜像
├─ runner core（资源管理：spawn 进程组 / killpg / timeout / rlimit / 输出截断 / 状态机 / 幂等）
└─ CliDriver 接口
      ├─ ClaudeCodeDriver   ← DLC_CLI=claude
      └─ CodexDriver        ← DLC_CLI=codex
```

### 3.1 ClaudeCodeDriver

```bash
claude -p "<prompt>" \
  --output-format stream-json \
  --max-turns 40 \
  --permission-mode acceptEdits \
  --add-dir /workspace/<run_id>
```

env（两档预设）：
```bash
# claude-code-litellm：指向网关，ANTHROPIC_MODEL=claude-sonnet-4-5（网关别名）
# claude-code-原生：ANTHROPIC_API_KEY=真实 key，不设 BASE_URL
```

### 3.2 CodexDriver

```bash
codex exec "<prompt>" --json --sandbox read-only --cd /workspace/<run_id>
```

模型连接（`~/.codex/config.toml` 或镜像内注入）：`codex-litellm` 用 `litellm/` provider + `base_url=http://gateway:8787/v1`；`codex-第三方直连` 用官方 provider + 真实 key。

> ⚠️ 两个 spawn 命令的 flag 需按 CLI 实际版本 pin（Claude Code / Codex CLI flag 演进快），spec 落地时锁定版本号。

### 3.3 状态映射（两 driver 共用）

| CLI exit | runner 状态 | sidecar 映射 |
|---|---|---|
| 0 | finished | SUCCESS（收产物→门禁） |
| 非 0 | failed | FAILED（retryable，带 error_summary） |
| 超时 SIGKILL | timeout | FAILED（retryable） |
| 收到 cancel | cancelled | FAILED |

### 3.4 接缝差距（诚实标注）

| 接缝 | OpenHands | Claude Code / Codex 首期 |
|---|---|---|
| #2 事件流 | 原生 append-only | ⚠️ 从 CLI stdout 重建（stream-json/json 逐行→状态事件），非原生 |
| #4 动作级确认 | ConfirmationPolicy | ⚠️ Claude 用 hooks、Codex 用 `--sandbox/--full-auto` 近似；阶段级把关仍在编排层 |
| #5 原生 OTel | Laminar 原生 | ❌ 无；runner 自报 in-flight/duration 指标，未来 CLI 版本补 |

---

## 4. sidecar 基类抽取

**发现**：拓扑 1（runner 独立服务）下，Claude Code / Codex 在 sidecar 侧是**同一个类**（区别在 runner 内部），故 sidecar 只需一个新类 `CliRunnerExecutor`。

### 4.1 现状问题

`OpenHandsExecutor`（~700 行）混了两件事：通用逻辑（workspace/git clone+commit/产物收集/CI 构建/沙箱只读，~500 行）与 OpenHands 特有（Agent Server REST，~200 行）。

### 4.2 抽取结果

```
StageExecutor（ABC，现有）
  └─ HttpAgentExecutor（新基类，承接全部通用逻辑）
       ├─ OpenHandsExecutor   → 只实现 _run_agent（/api/conversations 那套）
       └─ CliRunnerExecutor   → 只实现 _run_agent（/v1/runs 那套，runner_base 注入）
```

- 基类持 workspace/git/收集/CI/沙箱/退避 HTTP helper，抽象 `_run_agent(...) → (status, 产物根目录)`。
- `CliRunnerExecutor`：`runner_base` 从 `DLC_RUNNER_BASE`（或按 `DLC_EXECUTOR` 映射）读，prompt 打成 `POST /v1/runs`，轮询取终态，产物仍在基类 `_collect_artifacts` 收。

### 4.3 工厂改动

```python
if selected == "mock":  return MockExecutor()
if selected in ("claude-code", "codex"):
    return CliRunnerExecutor(runner_base=_RUNNER_BASES[selected])   # 同一类，不同 base_url
return OpenHandsExecutor()   # 默认

_RUNNER_BASES = {
    "claude-code": os.environ.get("DLC_CLAUDE_RUNNER_BASE", "http://claude-code-runner:8000"),
    "codex":        os.environ.get("DLC_CODEX_RUNNER_BASE", "http://codex-runner:8000"),
}
```

配套 `deploy/.env.example` 增 `DLC_CLAUDE_RUNNER_BASE` / `DLC_CODEX_RUNNER_BASE`。

### 4.4 变更安全红线（重构）

- 抽完 `OpenHandsExecutor` 行为**零变化**，现有 `tests/test_openhands_executor.py` 全绿；
- `git diff` 确认搬走的 ~500 行是**纯移动**，不夹带行为改动；
- `CliRunnerExecutor` 测试单独覆盖（打 mock runner，不动真 OpenHands）。

---

## 5. 一致哈希路由 + conversation_id 前置

### 5.1 现状

`conversation_id = uuid5(namespace, "{projectId}/{stageId}/{goalRef}")`，现在由 sidecar `conversation.py` 在请求**进来后**才算；而 LB `upstream-hash-by` 必须**路由前**拿到 → 前置到请求头。

### 5.2 方案

```
worker (SidecarHttpClient)
  ① 用 ctx.projectId/stageId/goalRef 算 conversation_id
  ② 塞请求头 X-DLC-Conversation-Id
        ↓
[ingress-nginx 头哈希] upstream-hash-by: $http_x_dlc_conversation_id
        ↓ 固定路由到同一 sidecar 副本
sidecar (CliRunnerExecutor) —— 同头透传 → runner 那跳（同哈希键）
        ↓
runner
```

两跳都走**同一个头 + 同一个 `upstream-hash-by`**（否则 run 的 POST 与后续 GET 会落到不同 runner 副本 → 404）。

### 5.3 uuid5 跨语言一致（关键）

conversation_id 是 `uuid5`（SHA-1 based），现只有 Python 版。TS `SidecarHttpClient` 要算同值。方案：**镜像实现 + 黄金测试**——TS 用 `uuid.v5`（或 `node:crypto` `createHash('sha1')` 手写），namespace/key 公式照抄 `conversation.py`；固定三元组的期望 uuid 固化，Python/TS 各断言到同一值，防公式漂移。

### 5.4 安全语义

`X-DLC-Conversation-Id` 只用于**路由**，不用于**鉴权/身份**。sidecar 收到后用它做续跑/幂等锚点；身份与权限仍以认证上下文（teamId 那套）为准，**不信任客户端头做授权**。

### 5.5 client 改动点

`SidecarHttpClient.executeStage()` 加两行：算 id + 塞头；`CliRunnerExecutor` 透传同头。client 打一个地址不变，LB 形态（本地单副本/本地 nginx/k8s ingress）不进代码。

---

## 6. 资源管理（代码侧必须守住的单实例资源）

> 扩缩容（HPA/副本数/阈值/排空）交运维既有规范，本 spec 不实现；以下六项是 runner 进程**内部必须自己保证**的，运维的服务器级规范管不到容器内部。

| 项 | 机制 | 默认值 | 为什么必须代码做 |
|---|---|---|---|
| 单 run 超时 | `limits.timeout_s` → 进程组 SIGKILL | 600s | agent 死循环不杀就永久占槽位 |
| 单 run 内存上限 | `RLIMIT_AS` | 4096MB | 单 run 内存失控拖死整个 runner |
| 单 run CPU 时间 | `RLIMIT_CPU` | 300s | 同上 |
| 输出截断 | `max_output_bytes` | 10MB | 防日志/磁盘被单 run 刷爆 |
| 单 runner 并发上限 | `DLC_RUNNER_MAX_RUNS` | 8 | 超了排队，压爆炸半径 |
| 进程组杀 + 收尸 | `start_new_session` + `killpg` + `waitpid` | — | CLI 会 fork 子进程，漏杀=僵尸/泄漏 |

**进程生命周期**（CLI 执行体最易出 bug 处）：

```python
subprocess.Popen(cmd, start_new_session=True, ...)   # setsid → 自成 pgid
os.killpg(os.getpgid(pid), signal.SIGKILL)           # 三处触发：timeout/cancel/SIGTERM 排空
# 之后 waitpid 收尸
```

`start_new_session=True` 是刚需：`claude`/`codex` 内部还会再拉起子进程（bash、工具进程），只杀顶层会漏杀。

**红线**（复用 `deployment-architecture.md §6.3`）：不能无脑扩 runner 打爆 LLM 上游；拓扑 1 的爆炸半径用「per-run rlimit + `DLC_RUNNER_MAX_RUNS` + Temporal activity retry」三道补偿。

**观测指标**（接 SK-07 监控层，非 HPA 实现）：`GET /v1/metrics/in-flight`（active/peak/total/max/利用率）+ `run_duration_ms` / `timeout_count` / `oom_count` / `cancel_count`，喂 BHS（S 冗余步数 / T Token 异常 / 失败模式）。

---

## 7. 测试与验证

### 7.1 真实 CLI smoke（人工，用临时 key）

| 用例 | 操作 | 通过标准 |
|---|---|---|
| Claude Code + 网关 | `DLC_EXECUTOR=claude-code`，`deepseek-v4-flash#claude`，跑一个 dev 阶段 | 真调工具、真写产物、回 SUCCESS |
| Codex + 网关 | `DLC_EXECUTOR=codex`，`deepseek-v4-flash#oai`，跑一个 dev 阶段 | 同上 |
| 失败路径 | 传不存在的 repo | 回 FAILED（retryable），不穿透 |

⚠️ 专门盯 **flash 是否真调工具**（`.env.example` 已注释"flash 会幻觉不调工具"）；若真不调，换 `deepseek-v4-pro#claude` 再验并记录。

### 7.2 单测（CI，shell 替身，不花钱）

| 被测 | 替身 | 断言 |
|---|---|---|
| 超时→SIGKILL | `sleep 700` + `timeout_s=1` | 进程组被杀，`timeout`，无僵尸 |
| 内存 rlimit | 吃内存脚本 | 超限→`failed`，不拖死 runner |
| 输出截断 | `yes` 无限输出 | 截断到 `max_output_bytes` |
| 失败退出 | `exit 42` | `failed` 带 error_summary |
| 正常写产物 | `cat > req-doc.md` | `finished`，产物被收 |
| 幂等 | 同 run_id 二次 POST | 不重复 spawn |

### 7.3 黄金测试（锁 uuid5 跨语言）

固定 `("proj-1", "dev", "goal-x")` 的期望 uuid，Python `conversation.py` 与 TS `SidecarHttpClient` 各断言到同一值。

### 7.4 回归

`OpenHandsExecutor` 抽基类后，现有测试全绿 + PoC 行为零变化。

---

## 8. 部署要求（给运维团队，非代码）

1. runner 无状态、可水平扩缩（可多副本）。
2. 亲和键 = 请求头 `X-DLC-Conversation-Id`，需 `upstream-hash-by`（社区版 ingress-nginx）一致哈希。
3. 缩容需优雅排空（等在跑 run 完成）。
4. 不能无脑扩 runner 打爆 LLM 上游（配额 + 退避熔断）。

---

## 9. 配置页面化 + 团队 key 绑定

### 9.1 两层配置模型（化解"预设 vs 团队差异"）

| 层 | 谁能动 | 干什么 | 页面形态 |
|---|---|---|---|
| 预置库 | 平台管理员 | 维护通用预设（`claude-code-litellm` 等） | 只读下拉 |
| 团队自定义预设 | 团队定制者角色（非普通成员） | 在合法组合里新建团队专属预设 | 定制者编辑页 |

- 普通用户：FlowTemplate 阶段配置里**选一个预设名**，一步操作，不能自由拼 executor×model。
- 定制者：只能从平台开放的合法组合选（不会配出"Codex + Anthropic 直连"这类不存在组合）。
- 复用现有先例：`packages/org/src/team-template.ts`（团队级模板绑定）+ FlowTemplate 阶段配置。

### 9.2 API key 按团队解析（防串 key + 成本分摊）

**核心规则：API key 从来不是用户可填/可选字段。**

```
预设里只存「引用」：modelConnection + 模型名
真实 api_key 在「团队 → 模型连接 → key」绑定表
执行时按「当前用户所属团队」服务端解析，前端永不见 key 明文
解析顺序：认证用户 → teamId → 该团队 key 绑定 → 注入执行体
```

"团队 A 串到团队 B 的 key"被三层防住：① key 由 `context.teamId` 解析，不从用户输入读；② api 层鉴权：用户只能跑自己团队 project/stage，跨团队 403；③ key 明文永不下发前端。

> 复用既有先例：SSH key 已按团队解析（`git_workspace.py` `resolve_ssh_auth` → `{DLC_SSH_KEY_DIR}/{teamId}/id_rsa`），LLM key 走同模式。

---

## 10. 契约变更清单

| 变更 | 内容 | 现状 |
|---|---|---|
| `StageContext` 增 `teamId` | api 认证用户 → 团队 → `teamId`，api→worker→sidecar 透传，执行体据此解析团队 key | **当前契约缺此字段**（`packages/contracts/src/generated/types.ts:292` 无 `teamId`）；`git_workspace.py` 已 `getattr(context, "teamId", None)` 但未接上，SSH key 靠 `DLC_TEAM_ID` env 兜底 |
| 新增 `DLC_EXECUTOR` 取值 | `claude-code` / `codex` | 现仅 `mock` / `openhands` |
| 新增 env | `DLC_CLAUDE_RUNNER_BASE` / `DLC_CODEX_RUNNER_BASE` / `DLC_RUNNER_API_KEY` / `DLC_RUNNER_MAX_RUNS` / `DLC_CLI` | 无 |

---

## 11. 待对齐项（Deferred，跨会话依赖）

`StageContext.teamId` 的落地依赖**另一会话正在建设的 team 功能**（`packages/org` / `apps/web/src/pages/Config` 已在改动中）。本 spec 把 `teamId` 当作**预留接缝**：先定义"执行体按 `context.teamId` 解析团队 key"的契约语义，字段来源/透传方式等该会话输出后对齐，不阻塞其它条目推进。

---

## 12. 安全红线

1. 临时验证 key（`sk-...`）只进 `deploy/.env`（已 gitignore），**绝不提交仓库**；正式环境走团队 key 绑定。
2. `#claude`（Anthropic 协议）只覆盖 Claude Code；Codex 需 `#oai`（OpenAI 兼容）变体。
3. `flash` 幻觉不调工具是已知风险（`.env.example` 注释），首次 smoke 专项验证，必要时换 `pro`。
