# DSH Docker 部署 — 最终版 v2（单容器 + 文件式模型配置）

- **状态**：已在测试环境验证可运行（`https://172.16.240.124:18080` 可访问、工作区可添加、LLM 链路通）
- **位置**：`/pkfare/servers/dsh/`
- **约束**：现有用户（baize）· 版本与本地一致 · 手工复制（无 rsync/scp）· **单容器**（nginx+dsh 一体）· **模型用文件配置**（UI 编辑密钥类配置被 DSH 安全设计限制为仅 localhost，见 §10）

---

## 0. 结论速览

| 事项 | 结论 |
|---|---|
| 容器数 | **1 个**（nginx + dsh 一体，一个 Dockerfile + 一次 docker run） |
| 模型/密钥配置 | **改 `data/settings.yaml` + `data/.credentials.yaml` + 重启**（路 B，唯一远程可靠方式） |
| UI 配模型 | ❌ 设计限制：`settings.*`/`credentials.*`（含 API key）**只认 loopback**，`--trusted-host` 无效，远程经反代必 403 |
| agent 的 git | 镜像内已装 git/openssh；deploy key 放 `/pkfare/servers/dsh/ssh/`（不碰 ~/.ssh）+ `GIT_SSH_COMMAND` 控制 |
| headroom | 按约定服务端不启用 |
| 网络 | nginx(18080, 自签 HTTPS) → 容器内 dsh(127.0.0.1:3080) |

---

## 1. 架构

```
Mac 浏览器
   │  https://172.16.240.124:18080（自签证书）
   ▼
┌─ docker 容器 dsh（单容器）─────────────────────────┐
│  nginx (18080 ssl, $http_host 反代)                │
│    └─► dsh web (127.0.0.1:3080)                    │
│         ├─ DSH_HOME=/dsh-home ◄─挂─ data/          │
│         ├─ 工作区 /workspaces   ◄─挂─ workspaces/  │
│         └─ git 经 GIT_SSH_COMMAND → ssh/ 的 deploy key
└────────────────────────────────────────────────────┘
        LLM → https://llm-cn.pkfare-inc.com/v1
```

## 2. 版本锁定表（与本地 Mac 一致）

| 组件 | 版本 |
|---|---|
| Node | v24.12.0 |
| pnpm | 8.15.9 |
| @deepseek-ai/dsh | 0.1.1-rc.2 |
| dsh-base / dsh-web-app / compaction-* | 全部 0.1.1-rc.2 |
| @deepseek-ai/dsh-mcp-client | 不装（headroom 移除） |

> npm 上有更新的 0.1.2-rc.1，勿装。版本靠两处锁：Dockerfile `pnpm add -g @deepseek-ai/dsh@0.1.1-rc.2` + data/ 里 package.json 的 `pnpm.overrides`。

---

## 3. 目录结构

```
/pkfare/servers/dsh/
├── Dockerfile
├── nginx.conf
├── entrypoint.sh
├── data/                     # → 容器 /dsh-home（DSH_HOME）
│   ├── settings.yaml
│   ├── .credentials.yaml     # chmod 600
│   └── profiles/web/         # package.json / pnpm-workspace.yaml / cordis.yml / cordis.patch.yml
├── workspaces/               # → 容器 /workspaces（agent 仓库）
└── ssh/                      # → 容器 /dsh-ssh（deploy key，chmod 600）
```

```bash
mkdir -p /pkfare/servers/dsh/{data/profiles/web,workspaces,ssh}
chmod 700 /pkfare/servers/dsh/data /pkfare/servers/dsh/ssh
```

---

## 4. `Dockerfile`（完整）

```dockerfile
FROM node:24.12.0-bookworm-slim

# nginx(反代) + git/openssh(agent 跑 git) + openssl(自签证书) + curl
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       nginx git openssh-client openssl curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# PNPM_HOME 必须显式设置并进 PATH（否则 pnpm add -g 报 ERR_PNPM_NO_GLOBAL_BIN_DIR）
ENV PNPM_HOME=/usr/local/share/pnpm
ENV PATH="${PNPM_HOME}:${PATH}"

RUN npm install -g pnpm@8.15.9 \
    && pnpm add -g @deepseek-ai/dsh@0.1.1-rc.2

# 前端 RPC 超时调长：历史加载 30s -> 120s；WebSocket 建连 3s -> 10s
# （VPN 慢网时 session.history 会超 30s 被浏览器主动 abort，报「历史加载失败：The user aborted a request.(internal)」
#   详见同目录 DSH-历史加载失败-超时修复.md）
RUN find /usr/local/share/pnpm/global/5/.pnpm \
        -path '*dsh-client-connection*/lib/client.js' -exec sed -i \
          -e 's/DEFAULT_TIMEOUT_MS = 3e4/DEFAULT_TIMEOUT_MS = 12e4/' \
          -e 's/streamOpenTimeoutMs: 3e3/streamOpenTimeoutMs: 1e4/' {} +

COPY nginx.conf /etc/nginx/nginx.conf

RUN mkdir -p /etc/nginx/certs \
    && openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
       -keyout /etc/nginx/certs/dsh.key \
       -out /etc/nginx/certs/dsh.crt \
       -subj "/CN=dsh" 2>/dev/null \
    && chmod 644 /etc/nginx/certs/dsh.key /etc/nginx/certs/dsh.crt

COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

EXPOSE 18080
ENTRYPOINT ["/entrypoint.sh"]
```

## 5. `nginx.conf`（完整；`$http_host` 是 fence 放行的关键）

```nginx
pid /tmp/nginx.pid;
error_log stderr warn;

events {}

http {
    access_log off;
    proxy_temp_path /tmp/nginx-proxy;
    client_body_temp_path /tmp/nginx-client;

    server {
        listen 18080 ssl;
        ssl_certificate     /etc/nginx/certs/dsh.crt;
        ssl_certificate_key /etc/nginx/certs/dsh.key;

        location / {
            proxy_pass http://127.0.0.1:3080;
            proxy_http_version 1.1;
            # 必须 $http_host（保端口），$host 会剥端口导致 DSH 的 origin 同源校验 403
            proxy_set_header Host $http_host;
            proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
            proxy_set_header X-Forwarded-Proto https;
            proxy_set_header Upgrade $http_upgrade;
            proxy_set_header Connection "upgrade";
            proxy_buffering off;
            proxy_read_timeout 3600s;
            proxy_send_timeout 3600s;
        }
    }
}
```

## 6. `entrypoint.sh`（完整）

```bash
#!/bin/bash
set -e
mkdir -p /tmp/nginx-proxy /tmp/nginx-client

if [ -d /dsh-home/profiles/web ]; then
    cd /dsh-home/profiles/web && pnpm install
fi

nginx &
exec dsh web --host 127.0.0.1 --port 3080 --no-open \
    --trusted-host "${DSH_TRUSTED_HOST:-127.0.0.1:3080}"
```

---

## 7. `data/` 配置（每个文件完整，手工建）

### 7.1 `data/settings.yaml`（轻量版，模型配置不写死）

```yaml
# 最小启动配置。模型不在此硬编码（见 §10：需模型时在此加，或用 localhost UI 配）。
permission:
  defaultPreset: danger-full-access
```
> 需要模型时，在 §10 看"模型配置模板"，把模板内容追加到这个文件，然后 `docker restart dsh`。

### 7.2 `data/.credentials.yaml`（chmod 600）

```yaml
version: 1
refs:
  DEEPSEEK_API_KEY: <真实key值>
```
```bash
chmod 600 /pkfare/servers/dsh/data/.credentials.yaml   # DSH 启动强制要求 owner-only
```

### 7.3 `data/profiles/web/package.json`

```json
{
  "name": "dsh-profile-web",
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"] } },
  "pnpm": {
    "overrides": {
      "@deepseek-ai/dsh-base": "0.1.1-rc.2",
      "@deepseek-ai/dsh-web-app": "0.1.1-rc.2",
      "@deepseek-ai/dsh-compaction-basic": "0.1.1-rc.2",
      "@deepseek-ai/dsh-command-compact": "0.1.1-rc.2",
      "@deepseek-ai/dsh-compaction-tool-result-pruner": "0.1.1-rc.2"
    }
  }
}
```

### 7.4 `data/profiles/web/pnpm-workspace.yaml`

```yaml
packages:
  - .
nodeLinker: hoisted
autoInstallPeers: false
```

### 7.5 `data/profiles/web/cordis.yml`

```yaml
# dsh profile root — an empty entry list. The tree is composed as patches:
# each bundle in package.json's dsh.profile.bundles, then cordis.patch.yml, then any
# --patch overlays. Edit cordis.patch.yml, not this file.
[]
```

### 7.6 `data/profiles/web/cordis.patch.yml`（服务端版，无 headroom）

```yaml
# Patch layer — applied after every bundle layer.
# Enable context compaction: dsh-base bundles the plugins, but the web-app
# preset does not mount the compaction group by default (2026-08-17).
- id: compaction
  name: cordis:group
  group: true
  isolate:
    compaction: true
    toolResultPruner: true
  config:
    - id: compaction-basic
      name: '@deepseek-ai/dsh-compaction-basic'
    - id: command-compact
      name: '@deepseek-ai/dsh-command-compact'
    - id: tool-result-pruner
      name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
      config:
        thresholdChars: 8192
        headChars: 4096
        tailChars: 1024
```

---

## 8. SSH deploy key（agent 的 git，不碰 ~/.ssh）

```bash
ssh-keygen -t ed25519 -N "" -f /pkfare/servers/dsh/ssh/id_dsh
chmod 600 /pkfare/servers/dsh/ssh/id_dsh
cat /pkfare/servers/dsh/ssh/id_dsh.pub   # 公钥加到你的 git 账号/仓库
```

---

## 9. build + run（一次 docker run）

```bash
cd /pkfare/servers/dsh
docker build -t dsh:allinone -f Dockerfile .

docker rm -f dsh 2>/dev/null || true
docker run -d --name dsh \
  -p 18080:18080 \
  --user "$(id -u):$(id -g)" \
  -v /pkfare/servers/dsh/data:/dsh-home \
  -v /pkfare/servers/dsh/workspaces:/workspaces \
  -v /pkfare/servers/dsh/ssh:/dsh-ssh:ro \
  -e DSH_HOME=/dsh-home \
  -e HOME=/dsh-home \
  -e DSH_TRUSTED_HOST=172.16.240.124:18080 \
  -e 'GIT_SSH_COMMAND=ssh -i /dsh-ssh/id_dsh -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/tmp/dsh-known_hosts' \
  dsh:allinone
```

验证：
```bash
curl -sk https://127.0.0.1:18080 | head -3          # HTML
docker exec dsh sh -c 'git --version'               # git 在
docker exec dsh sh -c 'git ls-remote <你的git SSH地址> | head -3'   # deploy key 通
```

---

## 10. 模型配置（需要模型时再加）

启动时**不需要预配模型**（settings.yaml 保持轻量）。需要模型时二选一：

**① 文件配置（远程可靠，推荐）**：往 `data/settings.yaml` 追加模型配置模板：

```yaml
llm-deepseek:
  baseURL: <你的 LLM 网关地址，OpenAI 兼容 /v1>
  models:
    - id: <模型id，如 deepseek-v4-pro#oai>
      name: <显示名>
      contextWindow: 1000000
agent-default-model:
  provider: deepseek-official
  model: <默认模型id>
  reasoningEffort: high
```
并在 `data/.credentials.yaml` 加对应 key 引用，然后 `docker restart dsh`。

**② UI 配置（仅 localhost 可用）**：DSH 源码把 `settings.*` / `credentials.*`（含 API key）列为 **PRIVILEGED_METHODS，硬编码只认 loopback**（Host=localhost/127.0.0.1），`--trusted-host` 对它们无效——从域名/反代访问时必 403（实测 `credentials.describe` 403）。这是 DSH 防"反代把密钥泄露给远程"的安全设计，无配置可绕过。只有**本机浏览器**或 **SSH 隧道**访问（Host 是 127.0.0.1）时 UI 才能编辑密钥/模型。

---

## 11. 验证清单

- [ ] `docker run --rm dsh:allinone dsh --version` → 0.1.1-rc.2
- [ ] 首次 run 后 profile 内 dsh-web-app = 0.1.1-rc.2（`pnpm.overrides` 生效）
- [ ] `curl -sk https://127.0.0.1:18080` → HTML
- [ ] Mac `https://172.16.240.124:18080` 能开 GUI、添加工作区能列目录（fence 过）
- [ ] 会话里发任务 → agent 响应（LLM 链路通，settings.yaml 配的模型生效）
- [ ] agent 能 git clone/push（deploy key + GIT_SSH_COMMAND 通）

## 12. 已知限制

1. **UI 配模型/密钥**：仅 localhost 可用（见 §10），远程用文件配置。
2. **headroom**：服务端未启用（上下文压缩 MCP 不可用，主功能不受影响）。
3. **basic auth**：当前 nginx 无 auth（自签 HTTPS）。正式使用前建议加 `auth_basic`（但注意：即使加了 auth，settings/credentials 的 loopback 限制依然在——那层不是 auth 能解的）。
4. **skills**：服务端 ~/.dsh/skills 为空（本地 skills 是 symlink 无法手拷），DSH 无 skills 可跑，需要哪个 skill 再单独补。
