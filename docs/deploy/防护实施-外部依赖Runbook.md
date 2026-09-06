# 外部依赖 Runbook（运维/GitLab 管理员侧）

> 代码侧防护（A1 关 hooks / A2 URL·origin·ref 护栏 / A3 env 黑名单 / A4 build 加固 / A6 dotfile 收口+清理）已实现；以下为**必须在 GitLab / 部署层落实**的外部依赖，代码无法替代。

## 1. GitLab 服务端（组2 的唯一硬兜底）

代码侧护栏是「减速带」，真正的硬闸门是服务端。对每个 DLC 目标仓库（如 `baize/baize-ci-workorder`）：

- **受保护分支**：将集成/主分支（`main`、`dev` 等）设为 Protected，且：
  - Allowed to push = Maintainers（或 None）；robot `developer`(Developer 30) 天然无权限；
  - Allowed to force push = 关闭；
  - Allowed to merge = Maintainers（人合 main，机器人不 merge）。
  - GitLab 14.3 路径：Settings → Repository → Protected branches（或 API `POST /projects/:id/protected_branches`）。
- **Push Rules**（Settings → Repository → Push rules，需 GitLab Premium/自建）：
  - 禁止 commit 中携带密钥/私钥（`Prevent committing secrets`）；
  - 可选：限制 committer 邮箱格式（`@pkfare.com`），与「commit author=阶段负责人」验收对齐。
- **（可选更强）server pre-receive hook**：在服务端仅放行 `refs/heads/dlc/*` 的 robot 推送、拒绝其余 refs/force/delete——覆盖代码侧白名单管不到的 refs 旁路。

## 2. 凭据零落盘（组4 根治）

- 目标：robot SSH 私钥**不落盘**（或仅 sidecar 进程可见），agent 容器/进程读不到。
- 方案 A（推荐）：GitLab **Project Access Token**（scope=`write_repository`，设到期日）替代 SSH 私钥；sidecar 每次 push 经 `GIT_ASKPASS`/credential helper 注入，**绝不写 `.git/config`**。
- 方案 B：按 repo 生成 **deploy key**（只读+写限定该 repo），由 secret 注入 sidecar。
- 现状兜底（已部分满足）：`docker-compose.scale.yml` 将 key 目录 `:/keys:ro` 只读挂载**仅进 sidecar**、agent 容器不挂载；本地/单机同 uid 形态仍属暴露面，生产务必用方案 A/B。

## 3. uid/容器隔离（组1 根治，部署形态）

- agent 运行在**独立容器**、以**非 root、且 ≠ sidecar 进程 uid** 运行（当前 `agent-server` 容器已独立，需确认内部以非 root 运行）。
- workspace 卷：生产改为**容器只读挂载**承载 readOnly 语义（代码注释已自认 chmod 是「权限近似」）；`/tmp` 挂 `noexec` 防逃逸载体。
- 网络出口白名单：agent 侧只允许 `GitLab` + `LLM 网关`，其它外向连接默认阻断。
- 高危阶段**禁用同机内存回退模式**（`DLC_TEMPORAL_ADDRESS=` 回退只用于单机开发，生产走 Temporal）。

## 4. 部署环境变量（配合代码护栏）

```bash
DLC_GIT_ALLOWED_HOSTS=git.io.pkfare.com        # A2 host 白名单（逗号分隔可加端口）
DLC_SSH_KEY_DIR=/keys                          # 按团队 key 目录（只读挂载）
DLC_SSH_KNOWN_HOSTS=/keys/gitlab-known_hosts   # 指纹 pin（ssh-keyscan 生成）
DLC_TEAM_ID=<team>                             # 选 key：{DLC_SSH_KEY_DIR}/{team}/id_rsa
DLC_COMMIT_AUTHOR_NAME=<负责人username>        # 仅 Temporal 产线链兜底；内存链由 org.stageAssignments 注入
```

## 5. 待核实/待定（按需回填）
- 目标仓库 protected branch / push rules **覆盖率**（需逐 repo 确认）；
- robot token scope 是否含 `write_repository`、能否签发 Project Access Token（deploy token）替代 SSH key；
- agent-server 容器是否已以非 root 运行。
