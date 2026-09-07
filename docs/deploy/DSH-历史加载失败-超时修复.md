# DSH Harness「历史加载失败」超时修复手册

> 配套权威部署文档：`DSH-Docker部署-最终版.md`（完整 Dockerfile / nginx.conf / entrypoint.sh 以那份为准）。
> 本文只讲「历史加载失败」这个报错的**根因 + 修复 + 为什么这样改**，并给出 Docker 环境下的四套改法。

---

## 1. 现象

GUI 打开/切换会话时，聊天区顶部出现：

```
历史加载失败：The user aborted a request.（internal）
```

英文环境对应：

```
Failed to load history: The user aborted a request. (internal)
```

## 2. 结论（先说人话）

**不是 nginx 超时，是浏览器端把「加载会话历史」的请求主动掐断了。**

- 文案来自前端模板：`"chat.loadError": "历史加载失败：{message}（{code}）"`，其中 `message = The user aborted a request.`、`code = internal`。
- `internal` 是前端传输层的兜底错误码：请求在 HTTP 传输层被中止/失败时，客户端折叠成 `{ code: "internal", message: <浏览器报错> }`，**不是服务端返回的业务错误**。
- `The user aborted a request.` 是 Chromium 对 `AbortError` 的标准文案，即「fetch 被 AbortSignal 中止」。

## 3. 根因（代码级证据链）

加载历史走 `session.history` 这个一元 RPC（一次 `fetch` POST），它有一个**前端硬编码 30 秒超时**：

| 位置 | 内容 |
|---|---|
| `@deepseek-ai/dsh-client-connection` 的 `lib/client.js` | `const DEFAULT_TIMEOUT_MS = 3e4;`（= 30000ms = 30s） |
| 同上 | `streamOpenTimeoutMs: 3e3`（= 3s，WebSocket 建连超时） |
| `postJson()` | 用 `AbortSignal.timeout(this.timeoutMs)` 包住 fetch |

链路：**浏览器（30s 主动 abort）→ nginx（`proxy_read_timeout 3600s`，1 小时）→ dsh :3080**。浏览器 30 秒先放弃，nginx 的 1 小时超时轮不到触发。

触发场景：VPN 慢网时，`session.history` 响应体（50 条消息 + 投影）下载超过 30 秒 → `AbortSignal.timeout` 触发 → `fetch` 抛 `AbortError: The user aborted a request.` → 折叠成 `internal` → 渲染成上述文案。

## 4. 目标文件（唯一要改的文件）

服务端经 `/plugins/<id>/client.js` 下发该 bundle，对应磁盘文件（在 pnpm 全局仓里）：

```
/usr/local/share/pnpm/global/5/.pnpm/@deepseek-ai+dsh-client-connection@<版本hash>/node_modules/@deepseek-ai/dsh-client-connection/lib/client.js
```

> ⚠️ 路径里那串 `@0.1.1-rc.2_@...` 会随版本变化，**用 `find` 通配定位**，不要写死：
>
> ```bash
> find /usr/local/share/pnpm/global/5/.pnpm -path '*dsh-client-connection*/lib/client.js'
> ```

要改的两处（幂等 sed）：

```bash
sed -i \
  -e 's/DEFAULT_TIMEOUT_MS = 3e4/DEFAULT_TIMEOUT_MS = 12e4/' \
  -e 's/streamOpenTimeoutMs: 3e3/streamOpenTimeoutMs: 1e4/' \
  "<client.js 路径>"
```

- `3e4`(30s) → `12e4`(120s)：历史加载超时，**解决本报错的核心**。
- `3e3`(3s) → `1e4`(10s)：WebSocket 建连超时，VPN 慢时建议一起调（不调不影响历史加载报错）。
- 想更宽松可把 `12e4` 换成 `3e5`(300s)。

## 5. 为什么改完「不用重启服务」

- 服务端 `serveBundle` 是**每次请求都 `readFile` 现读文件**，不缓存内容。
- 响应头是 `cache-control: no-cache`。
- 所以改完文件 → 浏览器 **Ctrl+Shift+R 强制刷新**即生效，无需重启 `dsh web` / 容器。

验证下发值已变：

```bash
curl -s "http://127.0.0.1:3080/plugins/@deepseek-ai/dsh-client-connection/client.js" \
  | grep -oE 'DEFAULT_TIMEOUT_MS = [0-9e]*|streamOpenTimeoutMs: [0-9e]*'
# 期望：streamOpenTimeoutMs: 1e4  与  DEFAULT_TIMEOUT_MS = 12e4
```

## 6. Docker 环境要点（决定改法）

- 根文件系统是 overlay（重建容器即丢改动）；只有 `/dsh-home`、`/workspaces` 是宿主机挂载的持久卷。
- 容器以 **baize（uid 1001）** 运行；目标文件是 `root:root 644`。**容器内普通启动脚本跑的是 baize，写不了该文件**，改它必须 root 语境。
- 本环境是**普通 `docker run` + `/entrypoint.sh`，不是 docker compose**（pid 1 环境变量无 `COMPOSE_*`）。

### 6.1 方案一：临时改（`docker restart` 保留，`docker rm`/重建丢失）

宿主机执行（`docker exec` 用 root 覆盖容器内默认的 baize）：

```bash
docker exec -u 0 <容器名或ID> sh -c '
  find /usr/local/share/pnpm/global/5/.pnpm \
    -path "*dsh-client-connection*/lib/client.js" -exec sed -i \
      -e "s/DEFAULT_TIMEOUT_MS = 3e4/DEFAULT_TIMEOUT_MS = 12e4/" \
      -e "s/streamOpenTimeoutMs: 3e3/streamOpenTimeoutMs: 1e4/" {} +
'
```

改完浏览器强制刷新即可。

### 6.2 方案二：固化进镜像（推荐，重建不丢）

在 `DSH-Docker部署-最终版.md` 的 Dockerfile 里，`pnpm add -g @deepseek-ai/dsh` 之后加这一行（构建时以 root 执行，`find` 不写死版本 hash）：

```dockerfile
RUN find /usr/local/share/pnpm/global/5/.pnpm \
        -path '*dsh-client-connection*/lib/client.js' -exec sed -i \
          -e 's/DEFAULT_TIMEOUT_MS = 3e4/DEFAULT_TIMEOUT_MS = 12e4/' \
          -e 's/streamOpenTimeoutMs: 3e3/streamOpenTimeoutMs: 1e4/' {} +
```

重新 `docker build` 后，任何容器实例启动就是改好的。（该行已同步补进 `DSH-Docker部署-最终版.md`。）

### 6.3 方案三：bind-mount 改好的文件（不重建镜像）

```bash
docker cp <容器>:/usr/local/share/pnpm/global/5/.pnpm/@deepseek-ai+dsh-client-connection@<版本hash>/node_modules/@deepseek-ai/dsh-client-connection/lib/client.js ./client.js

sed -i -e 's/DEFAULT_TIMEOUT_MS = 3e4/DEFAULT_TIMEOUT_MS = 12e4/' \
       -e 's/streamOpenTimeoutMs: 3e3/streamOpenTimeoutMs: 1e4/' ./client.js
```

`docker run` 加挂载：

```
-v "$(pwd)/client.js:/usr/local/share/pnpm/global/5/.pnpm/@deepseek-ai+dsh-client-connection@<版本hash>/node_modules/@deepseek-ai/dsh-client-connection/lib/client.js"
```

### 6.4 方案四：真·启动脚本（root 入口 + 降权，改动面大，一般用不上）

只有想保留「容器每次起来现场打补丁」时才用。要点：容器以 root 启动，脚本打补丁后再 `setpriv` 降权到 baize。

幂等补丁脚本 `patch-dsh-timeout.sh`：

```bash
#!/bin/sh
set -e
F=$(find /usr/local/share/pnpm/global/5/.pnpm -path '*dsh-client-connection*/lib/client.js' -print -quit 2>/dev/null)
[ -z "$F" ] && { echo "patch-dsh-timeout: 未找到 client.js，跳过" >&2; exit 0; }
if grep -q 'DEFAULT_TIMEOUT_MS = 12e4' "$F" 2>/dev/null; then
  echo "patch-dsh-timeout: 已打过补丁，跳过"; exit 0
fi
sed -i -e 's/DEFAULT_TIMEOUT_MS = 3e4/DEFAULT_TIMEOUT_MS = 12e4/' \
       -e 's/streamOpenTimeoutMs: 3e3/streamOpenTimeoutMs: 1e4/' "$F"
echo "patch-dsh-timeout: 已打补丁 -> $F"
```

入口包装（root 打补丁后 `setpriv` 降权）：

```bash
#!/bin/bash
set -e
/usr/local/bin/patch-dsh-timeout.sh

exec setpriv --reuid=1001 --regid=1001 --clear-groups bash -c '
  set -e
  mkdir -p /tmp/nginx-proxy /tmp/nginx-client
  if [ -d /dsh-home/profiles/web ]; then cd /dsh-home/profiles/web && pnpm install; fi
  nginx &
  exec dsh web --host 127.0.0.1 --port 3080 --no-open \
      --trusted-host "${DSH_TRUSTED_HOST:-127.0.0.1:3080}"
'
```

## 7. 回滚 / 还原

- 手动改：还原改前 `cp` 的 `.bak`；或 `pnpm add -g @deepseek-ai/dsh@0.1.1-rc.2` 重装（覆盖回 30s）。
- Dockerfile 固化：删掉那条 `RUN sed` 后重新 build。
- 彻底根治需改 DSH 源码后重新 `pnpm run build`（`dsh-client-connection` 包源码不在本工作区）。

## 8. 附：排障时确认过的关键事实

- nginx 只设了 `proxy_read_timeout 3600s`（+`proxy_send_timeout 3600s`），**没有任何 30s 级截断**。
- `session.list` / `session.history` 服务端正常时仅 0.1~0.35s，慢是瞬时（VPN/繁忙），不是常态。
- DSH 服务进程稳定运行，无重启记录。
