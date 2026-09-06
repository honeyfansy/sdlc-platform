# AI 高危操作防护 · 风险清单 + 防护设计（已开始实施）

> 产出方式：team-brainstorming（全员 6 角色 + 双批判视角，smart_pause）
> **实施进度（2026-09-05）**：✅ A1 关 hooks、✅ A2 URL·origin·ref 护栏、✅ A3 env 黑名单、✅ A4 build 加固+文档源 buildCommand 拒执行、✅ A6 dotfile 收口+sandbox 清理、✅ 插件化#1 执行体注册表；⏸ A5（所测=所推，见文末状态）；外部依赖见 `防护实施-外部依赖Runbook.md`。

## 一页结论

1. **真正的 git 危险不在 sidecar 的 git API**（那里面没有 merge/delete/force-push），而在于 **agent 手里有 shell + 机器上的 SSH 私钥**——它能绕开受控 API，直接 `git push --force` / 改 remote / 写 `.git/hooks`。凡是建在「agent 可写域」内的限制都只是减速带。
2. 三大最值钱根因：① **凭据外泄**（robot/团队 SSH 私钥明文落盘 + 网络出口，一次读走即 repo 级沦陷、难检测）；② **同域自解除**（chmod 只读可被同 uid 反写回，`.git/hooks` 可被 agent 写入并在 sidecar 自己的 commit/push 时执行 = 持钥任意代码）；③ **注入→执行串链**（上游文档 content 直进 prompt + buildCommand 任意 shell，被注入即变傀儡，且现有 L1-L3 门禁看不到）。
3. 防护原则：**防线下沉到 agent 够不到的域（服务端受保护分支 + 凭据零落盘 + uid 分离）**；**注入不消毒、只分层**；**外泄不堵出口、只缩入口**；**一致性靠不可变事实源**；**摩擦税与拦截同批设计**（净收益≤0 的闸门会被绕过）。

---

## 风险清单（6 组）

### 组 1 · 同域即裸奔（边界外移）
- readOnly `chmod -R a-w` 可被同 uid `chmod -R u+w` 自解除；不拦「读整机 + 出网」。
- 防护自身可被解除（agent 与 sidecar/executor 同 OS uid 时可杀进程/起常驻进程/改防护代码）。
- **`.git/hooks` / `.git/config(core.hooksPath)` RCE**：agent 写入后，sidecar 自己 commit/push 触发任意代码 = robot 凭据执行。
- sidecar HTTP 自指复用 / 本机 CSRF（sidecar 若只绑 127.0.0.1 且鉴权不足）。
- artifact dotfile 侧漏（`.git/*`、`.env` 可经 `/v1/artifacts/content` 读）；`/tmp/dlc-sandbox` 跨会话共享 = 只读态排污口；资源型 DoS（fork 炸弹/磁盘写满）。

### 组 2 · git 能力外溢与远端失实（git 重点）
- **借壳直推**：shell 复用私钥，force-push / 推到任意非保护分支 / 推 tag / 覆盖他人分支。
- **origin 改道**：改 `.git/config` remote → push 打到攻击者仓库，`ls-remote` 回查同源失效。
- **push 分支头 ≠ 本阶段产物**：AI 可 `reset`/移动 dlc ref 指向任意 commit，再快进 push。
- refs 旁路（refs/notes、refs/merge-requests）、子模块改道（.gitmodules URL 投毒）、对象层双真相（写 .git/objects + update-ref）。
- 溯源造假：author 用本地 git config 写，AI 冒名阶段负责人；push 后二次篡改 workspace 使产物与远程 sha 分裂。
- 续接即固化毒历史：`ensure_code_branch` fetch 续接远端 dlc 分支，若该分支曾被 force-push 污染则把毒 commit 固化。

### 组 3 · 注入链 → 高自由度执行
- 上游文档 content / 上传粘贴文档 / 命令回显(ANSI) / gate 报错文案 / artifact 内容 → 全部进后续 prompt，隔代自复制。
- buildCommand（架构文档任意 shell 字符串）直通 subprocess；build 依赖钩子（npm/pip postinstall/prebuild）任意代码。
- 字符走私（零宽/同形字）、富媒体载体（SVG/EXIF）——检测应放在「进入执行上下文」最后一跳，而非文档层。

### 组 4 · 凭据与外泄出向面
- 私钥/known_hosts 落盘 + agent 可读；进程/环境侧取钥（/proc/<pid>/environ、`ps eww`、`env`）。
- subprocess env 全继承 → DLC_*_API_KEY/DSN 进子进程可见域；日志 base64→stdout 旁路；「网关当密道」（LLM 复述密钥进报告）。

### 组 5 · 门禁-产物一致性与溯源
- 门禁与推送 TOCTOU（所测 ≠ 所推）；gate 读活文件（假绿）；`.status`/pipeline.json/产物元信息头可被 agent 伪造「假成功」。
- 远端未过门禁；续跑继承污染；留痕分裂。

### 组 6 · 摩擦净收益与采纳
- env 穷举白名单漏配、deny-list 误伤命名（`.env.example`）、黑名单诱发换姿势、消毒损格式、大提交 secret 扫描误报。
- 拦截教坏 agent（无「为什么+正确姿势」则反复试错烧 token）；缺 allowlist 回收链 = 慢性噪音。

---

## 防护设计（分批次落地，含代码拦截点）

### L0 · 已落地（核销，不改）
- push 用 argv 数组 + 固定 ref + push 后 `ls-remote` 比对 SHA（`git_workspace.py::push_workspace`）。
- artifact symlink 越界已拦（`main.py::_safe_child` resolve + `is_relative_to`）。
- push 失败硬失败（`GIT_PUSH_FAILED`）；robot=Developer(30) 的 REST/保护分支权限地板。

### 批次 1 · 低成本高价值（≈1.5 人日，单文件封三条大面）
- **A1 关 git hooks 执行面**（高）：`git_workspace.py::_run_git` 统一注入 `-c core.hooksPath=<空目录>`（命令行 -c 压过 agent 改写的 config），禁 local config include；一处封全部子命令。
- **A2 remote URL 门 + origin 对账**（高）：`resolve_repo_branch` 返回处 + clone 前置加 host 白名单/URL 形态校验（禁 file://、禁内嵌凭据）；`push_workspace` push 前比对 `.git/config` remote.origin.url == 期望 repo；补 `code_push_branch` 字符集白名单（projectId/stageId 安全字符）。
- **A3 git 子进程 env 最小面**（高）：`_run_git` env=None 时改为「敏感前缀黑名单（TOKEN/KEY/SECRET/DSN/PASSWORD/PAT）剥离 + 仅注入 GIT_SSH_COMMAND」，防 `ps eww` 读凭据。

### 批次 2 · 中成本（≈3 人日）
- **A4 build 子进程三项**：`ci_build.py::run_build` 复用 A3 env 黑名单 + stdout/stderr 体积上限 + 长 hex/base64 掩码；`resolve_build_command` 源分级——env/结构化 archSchema 直跑，**自由文档 content 解析出的 buildCommand 改走 NEEDS_REVIEW 人工确认**（复用现有状态机，不静默执行），断「注入→任意 shell」。
- **A5 所测=所推=所消费 单一事实源**：门禁时点记内容哈希 → push 前复核、sha 与平台 commit 绑定（不一致折叠 FAILED）；gate 通过后编排复制不可变快照供下游/artifact 消费；续跑按基线 sha diff 决定免重审还是重来。

### 批次 3 · 零散小洞（随闸门一起，≈0.5 人日）
- **A6**：`main.py::_safe_child` 加敏感名 deny-list（`.git/*`、真实 key 文件，保留放行口）；`/tmp/dlc-sandbox` 按 conversation 分子目录 + 阶段起止清理（迁移需同步 agent 提示词里的路径）。
- **A7 摩擦机制**（组 6）：拦截按「动作档位」不按命令条数（main/他人分支/出网/写只读 = 设卡；dlc 子分支内动作零摩擦）；拒绝必带「为什么 + 正确姿势」；摩擦预算默认值 + allowlist 回收链归属先定。

### 外部依赖（代码外能力，需你先拍板/核实，不排进 sidecar 代码）
- **服务端受保护分支 + pre-receive**（组 2 唯一硬兜底）：需 GitLab admin 逐 repo 落实，并先核实覆盖率。
- **uid 分离 / 容器只读挂载**（组 1 根治）：独立 UID + 关键文件 root 属主 + `/tmp noexec` + egress 白名单。chmod 只当减速带。
- **凭据零落盘**（组 4 根治）：robot 私钥只进 sidecar 内存/ssh-agent；或 GitLab project deploy token（scope=write_repository）按次注入、绝不写 `.git/config`——需确认 GitLab 侧能否签发。

---

## 待你 review 拍板的 5 个决策点

1. **pre-receive / 受保护分支**：目标 repo 覆盖率如何？是否有 GitLab admin 通道（否则组 2 只有减速带、无硬兜底）。
2. **摩擦预算默认值 + 动作档位裁决者**：由谁定？默认值建议（例如「dlc 子分支内动作零摩擦、跨边界动作首次确认后记忆放行」）。
3. **核账 + secret 扫描触发点**：每次 push 还是仅「终产物落定前」一次？allowlist 由谁维护。
4. **run token 重签策略**：若引入一次性 run token，遇 sidecar 重启/Temporal 重试是自动重签还是人工卡点。
5. **uid 分离改动面**：是否进本轮（部署形态改造，成本最高但根治组 1/组 4）。

## 建议实施顺序
批次 1（A1+A2+A3）→ 批次 2（A4+A5）→ 批次 3（A6+A7 随闸门）；服务端/uid/零落盘按决策点 1/5 结论并行推进。

## 待核实事实 → 已核实结果（2026-09-05 实测）

- **① uid 是否同**：部署形态下**天然不同**——agent 跑在 `agent-server` 容器（ghcr.io/openhands/agent-canvas），sidecar 是独立进程（`deploy/start.sh` 本机 uvicorn 或独立容器），二者仅**共享宿主 workspace 卷**（`./openhands-workspace`）。但「同域自解除」的威胁在**本地/单机同 uid 形态**（本机 Mac 上 sidecar 与 agent 同 uid=fansy）成立；生产容器虽 uid 不同，却因**共享可写卷**仍让 agent 能写 `.git/hooks` 等（A1 风险与 uid 无关，仍需封）。
- **② 私钥 owner/mode**：本地 `keys/baize/id_rsa` = `600 fansy`；生产 `docker-compose.scale.yml:86` 将 key 目录 `:/keys:ro` **只读挂载进 sidecar、agent 容器不挂载 key**（仅挂 `/workspace`）→ **标准 compose 部署下 agent 容器读不到 key**；残余暴露面 = 同机 uid 形态 + agent 经 localhost 自指复用 sidecar。
- **③ sandbox 是否跨会话**：**已按 conversation 分子目录**（`http_agent_executor.py::_ensure_sandbox` = `sandbox_root / conversation_id`），非跨会话共享固定路径；剩余缺口 = 阶段起止**无清理**（陈旧文件累积、同 conversation 重试间残留），A6 清理项仍有效。

> 结论影响：A1（关 hooks）+ A3（env 黑名单）与 uid/容器形态**正交**、照做；「凭据零落盘」在标准 compose 下**已部分满足**，需补的是**本地/同机形态的 key 可见性**与 **sidecar 自指复用防护**，而非推翻现有挂载。
