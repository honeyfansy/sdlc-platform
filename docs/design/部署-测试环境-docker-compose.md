# 部署文档 — 测试环境（VM + docker-compose）

> 版本：v1（草稿蓝本）
> 依据：`部署架构决策-云化与高可用-v1.md`（生产云化决策的**测试环境简化版**）、`系统架构设计报告-ai-dlc-l2-v1.md` §6.4/§9、PoC 已跑通配置（`poc-temporal/docker-compose.yml`、`poc-langfuse/docker-compose.yml`、`poc-sidecar/`）
> 部署形态：本地机房 1 台 VM + docker-compose；数据全部外置 named volume；可迁移 k8s

> ⚠️ **本文档基于当前设计定案编写**，后续需根据实际开发产物（容器镜像名、端口、环境变量、配置项）做调整——开发完成后回填实际镜像/配置。本文档是**部署蓝本而非最终定稿**（详见 §9）。

> ✅ **当前状态**
>
> | 项 | 状态 |
> |---|------|
> | 自研容器拆分 | **已对齐**：原设计「orchestrator（控制面 + Temporal worker 同进程，:3001）」按实际产物拆为 **api（@dlc/api 控制面，:3000）** + **worker（@dlc/worker，Temporal worker 骨架，无 HTTP 端口）**；原「app（界面+BFF，:8080）」改为 **frontend（nginx + Umi Max dist 静态资源，:80）**；sidecar 端口由 PoC 的 8790 对齐为实际 **8000** |
> | 镜像构建说明 | **已回填**（§3.5）：api/worker = node（pnpm workspace build）+ dist；sidecar = python slim + pip；frontend = node 构建 dist + nginx |
> | 环境变量表 | **已回填**（§5.2）：`DLC_SIDECAR_BASE` / `DLC_MODEL_TEMPLATE` / `DLC_API_BASE` / `DLC_EXECUTOR` / `DLC_MOCK_RESULT_STATUS` 等 |
> | **配置方式** | **env 参数化**：所有中间件（Postgres/Temporal 的 用户名/密码/端口/镜像/库名）与自研服务连接（DATABASE_URL / TEMPORAL_ADDRESS / DLC_SIDECAR_BASE / DLC_LLM_*）均通过环境变量配置；完整清单见 `sdlc-platform/deploy/.env.example`（复制为 `.env` 后改，`.env` 已被 gitignore 防泄露真实密码） |
> | 依赖关系 | **已明确**：api → sidecar + Postgres + Agent Server（OpenHands）；frontend → api；worker → Temporal |
> | MVP 现状 | **已标注（联调已验证）**：真实边车 HTTP 客户端（SidecarHttpClient 下沉 `@dlc/tool-client`）+ 真实 Temporal worker + **OpenHands Agent Server（沙箱+多步工具）** 已接线，Temporal → worker → 边车 → Agent Server → DeepSeek 真实生成产物已验证；读模型/配置/产物元数据/审计已接 Postgres 四表；S3/MinIO 产物内容 + Langfuse OTLP 待接 |
> | 待接线项 | S3/MinIO 产物内容存储、Langfuse OTLP 上报、dlc 库 schema 迁移方式、动作级确认（ConfirmationPolicy，MVP ack 桩）（详见 §9） |

---

## 0. 决策摘要（本测试环境遵循的定案）

> **网络访问策略**：所有服务（数据库/中间件/自研服务/前端）统一绑定 `0.0.0.0`（可远程访问），
> **访问控制交给网络层**（云安全组 / 防火墙 / VPN / 内网网段），**不用 `127.0.0.1` 绑定锁死远程能力**。
> 容器内健康检查探活仍用 `127.0.0.1`（容器自身回环，与对外绑定无关）。生产鉴权另议（见 §5.2 密钥/env）。

| # | 决策 | 内容 |
|---|------|------|
| D1 | 环境 | 本地机房 1 台 VM，docker compose 单机编排 |
| D2 | 数据库统一 | **1 个 Postgres 实例分 4 库**：`temporal` / `temporal_visibility` / `langfuse` / `dlc`（生产云化是 MySQL(RDS)+Postgres(RDS) 双引擎，测试环境收敛为单 Postgres，见 §3.3 迁移说明） |
| D3 | 保留 Langfuse | 完整观测/eval 底座：Postgres + ClickHouse + Redis + MinIO 四依赖全部自托管 |
| D4 | 数据外置 | 4 个有状态组件（postgres/clickhouse/redis/minio）全部挂 docker named volume，重启不丢 |
| D5 | 可迁移 k8s | 标准镜像 + 环境变量注入 + named volume（对应未来 PVC）+ 健康检查，**不硬编码**（主机名/IP/路径全部走 compose 服务名与 env 注入） |

**容器口径**：按**枚举口径**共 **11 容器 = 4 有状态 + 7 无状态**（temporal / langfuse-web / langfuse-worker + 自研 4 容器 api / worker / sidecar / frontend）。
> 自研拆分说明：原设计 ADR-002 S-A9 假设「编排层 Fastify 控制面 + Temporal worker 物理同进程」；实际开发产物为**两个独立包**——`@dlc/api`（控制面，组合根装配 P1~P5+observability）与 `@dlc/worker`（Temporal worker，当前骨架待接线），故拆为 2 个容器。

---

## 1. 部署架构图

```
┌─────────────────────────────────────────────────────────────────────────────┐
│  测试环境：ai-dlc-l2-test ｜ 1× VM（Docker Engine + compose v2）             │
│  对外：全部服务绑定 0.0.0.0（可远程访问）；访问控制交网络层防火墙/VPN/安全组，不用 127.0.0.1 锁死  │
└───────────────────────────────┬─────────────────────────────────────────────┘
                                │ 局域网用户（评审 / 审批 / 看板）
┌───────────────────────────────▼─────────────────────────────────────────────┐
│  无状态层（stateless，7 容器 · 标准镜像可迁移 k8s · 重启/重建不丢数据）        │
│                                                                             │
│   ┌──────────────┐  HTTP   ┌───────────────────┐  gRPC  ┌────────────────┐   │
│   │ dlc-frontend │────────▶│ dlc-api           │───────▶│ temporal       │   │
│   │ nginx + dist │         │ 控制面 @dlc/api    │ ⚠️worker│ 工作流引擎      │   │
│   │ :80 对外     │         │ :3000             │ 接线待集成│ (auto-setup)  │   │
│   └──────────────┘         └───────┬───────────┘        │ :7233          │   │
│                                    │ DLC_SIDECAR_BASE    └───────┬────────┘   │
│                                    │ ⚠️真实客户端待接线           │ ⚠️gRPC       │
│   ┌────────────┐  HTTP  ┌──────────▼───────────┐   ┌────────────▼─────┐       │
│   │ dlc-sidecar│◀───────│ (SidecarHttpClient)  │   │ dlc-worker       │       │
│   │ Python 边车 │        │ 待接线（MVP 用进程内   │   │ @dlc/worker 骨架  │       │
│   │ :8000      │        │  MockToolExecutor)   │   │ 无 HTTP 端口      │       │
│   └─────┬──────┘        └──────────────────────┘   └──────────────────┘       │
│         │  HTTP/OTLP ⚠️待集成                                                   │
│   ┌─────▼────────┐  ┌─────────────┐                                            │
│   │ langfuse-    │  │ langfuse-   │                                            │
│   │ web :3000    │  │ worker :3030│                                            │
│   │ (观测控制台)  │  │ (队列消费)   │                                            │
│   └──────────────┘  └─────────────┘                                            │
└───────────────────────────────────┬─────────────────────────────┼────────────┘
                                    │ 容器内网（服务名互访，无硬编码 IP）         │
┌───────────────────────────────────▼─────────────────────────────▼────────────┐
│  有状态层（stateful，4 组件 · 数据全部外置 docker named volume）               │
│                                                                             │
│  postgres:5432            clickhouse:8123/9000   redis:6379    minio:9000   │
│  ┌─────────────────────┐  ┌──────────────────┐  ┌───────────┐  ┌─────────┐   │
│  │ 统一实例分 4 库       │  │ Langfuse 分析库   │  │ Langfuse  │  │ S3 兼容  │   │
│  │ · temporal           │  │ (v4 强制 CH)     │  │ 队列       │  │ buckets │   │
│  │ · temporal_visibility│  └──────────────────┘  │ noeviction│  │ langfuse│   │
│  │ · langfuse           │                        └───────────┘  │ dlc     │   │
│  │ · dlc（自研业务库）   │                                       │ (产物/  │   │
│  └─────────────────────┘                                       │  AC/事件)│   │
│  ┌────────────────────────────────────────────────────────────┐└─────────┘   │
│  │ named volumes（重启不丢 → k8s 对应 PVC）                    │              │
│  │ dlc_postgres_data · dlc_clickhouse_data(+logs) ·          │              │
│  │ dlc_redis_data · dlc_minio_data  （+可选 dlc_sidecar_persistence）        │
│  └────────────────────────────────────────────────────────────┘              │
└──────────────────────────────────────────────────────────────────────────────┘
```

**数据流要点**：
- api（@dlc/api 控制面）是编排入口：`frontend(nginx) → api(:3000)`（HTTP）。**MVP 执行链**：api 进程内 `FlowEngineImpl`（内存状态机）+ `MockToolExecutor`（确定性 mock）——**未接真实 DB / Temporal / 边车**。**集成阶段执行链**：`api(FlowEngine) → worker(Temporal worker) → sidecar(/v1/stages/run) → OpenHands`；状态与事件历史由 Temporal 托管（待接线）。
- 观测链路：**MVP** observability 为 `MemoryJsonlSink`（内存 sink，不落盘），OTLP 上报待集成；集成后编排层 / 边车经 **OTLP** 上报 Langfuse（`http://langfuse-web:3000/api/public/otel`）；Langfuse 事件先落 **MinIO** 再入 ClickHouse（容灾锚点，V-OBS-03）。
- 自研业务数据：**MVP 各编排模块为内存实现（InMemoryStorage / InMemoryTemplateRepository），未落库**；集成后读模型 / 审计 / 配置 → `dlc` 库，产物 / AC 基线 / 事件 JSONL → MinIO `dlc` bucket（Claim Check 模式，内容留对象存储，状态只存引用）。

---

## 2. 组件清单表（11 容器）

> 自研 4 容器（#8~#11）**已按实际开发产物回填**（镜像 / 端口 / 环境变量，见 §3.5 / §5.2）；其余 7 个为 PoC 已跑通的标准镜像。⚠️ 自研容器与真实 DB / Temporal / 边车 HTTP 的接线均为 MVP 预留，标注「待接线」（§9）。

| # | 组件 | 角色 / 说明 | 镜像（可经 .env 覆盖） | 宿主端口 | 依赖（等健康） | 数据卷 | 有状态 |
|---|------|------------|----------------------|---------|---------------|--------|:---:|
| 1 | postgres | 统一数据库：1 实例 4 分库（temporal/temporal_visibility/langfuse/dlc），init 脚本自动建库 | `postgres:16`（Temporal PG16 已跑通；Langfuse 要求 ≥15） | 0.0.0.0:5432 | — | `dlc_postgres_data` | ✅ |
| 2 | clickhouse | Langfuse 分析库（v4 强制，≥25.12） | `clickhouse/clickhouse-server:25.12` | 0.0.0.0:8123 / 9000 | — | `dlc_clickhouse_data` + `dlc_clickhouse_logs` | ✅ |
| 3 | redis | Langfuse 队列（≥7，`maxmemory-policy noeviction`） | `redis:7` | 0.0.0.0:6379 | — | `dlc_redis_data` | ✅ |
| 4 | minio | S3 兼容存储：`langfuse`（事件/媒体）+ `dlc`（产物/AC/事件）bucket | `cgr.dev/chainguard/minio` | 0.0.0.0:9000（API）/ 9001（Console） | — | `dlc_minio_data` | ✅ |
| 5 | temporal | 工作流引擎；`auto-setup` 启动时用 temporal-sql-tool 自动迁移 temporal/temporal_visibility schema | `temporalio/auto-setup:1.27.0`（版本待定版后固定） | 0.0.0.0:7233 | postgres | —（无状态） | ❌ |
| 6 | langfuse-web | 观测控制台 + OTLP 入口 + v2 API；首启自动初始化 org/project/user | `docker.langfuse.com/langfuse/langfuse:4` | 3000（对外） | pg/ch/redis/minio 全健康 | — | ❌ |
| 7 | langfuse-worker | 队列消费（ingestion → CH/S3）；与 web 同一套 env | `docker.langfuse.com/langfuse/langfuse-worker:4` | 0.0.0.0:3030 | 同上 | — | ❌ |
| 8 | api | 自研控制面：@dlc/api（Fastify），8 路由（health / pipeline / running / start / decisions / retry / artifacts put+get），组合根 `assemble()` 装配 P1~P5+observability | `ai-dlc-l2/api:test` | 内网 api:3000（宿主调试 127.0.0.1:3010，避开 langfuse-web 的宿主 3000） | sidecar + postgres（DB 接线待集成） | — | ❌ |
| 9 | worker | 自研 Temporal worker：@dlc/worker（当前为骨架占位，真实 worker/Activity 待集成；MVP 执行链为 api 进程内内存状态机，本容器可不启动） | `ai-dlc-l2/worker:test` | 无 HTTP 端口（仅内网 gRPC → temporal:7233，待接线） | temporal（待接线） | — | ❌ |
| 10 | sidecar | 自研 Python 边车（FastAPI，端口 8000）：`POST /v1/stages/run` / `POST /v1/stages/{id}/confirm` / `GET /v1/health`（M-TOOL-01，AT-6 业务状态一律 200） | `ai-dlc-l2/sidecar:test` | 0.0.0.0:8000 | —（MVP MockExecutor 无外部依赖；OpenHands/LLM 待集成） | 可选：`dlc_sidecar_persistence`（对话事件，FR-08 待集成） | ❌ |
| 11 | frontend | 自研前端：Umi Max 构建 dist 静态资源，nginx 托管 :80；`DLC_API_BASE`（构建期注入 .umirc.ts define）指向 api | `ai-dlc-l2/frontend:test` | 80（对外） | api | — | ❌ |

**附加容器（可选，不计入 11）**：
- `temporalio/ui:latest`（temporal-ui，端口 8081:8080）——测试环境强烈建议加，便于人工排查 workflow/事件历史；生产云化不需要。
- LLM 网关（litellm，FR-03 待定）——若实施作为附加容器或宿主进程，api / sidecar 经 env 注入其地址。
- 生产云化差异：测试环境的 MinIO/Redis/ClickHouse 在云化后替换为云 S3/ElastiCache/ClickHouse Cloud（部署决策 v1 §七），Postgres 分拆为 RDS MySQL（temporal+dlc）+ RDS Postgres（langfuse）——见 §8 迁移对照。

---

## 3. 完整 docker-compose.yml 草稿

> 使用方式：`deploy/docker-compose.yml` + `deploy/.env`（见 §5）+ `deploy/init/01-create-databases.sh`（见 §4）。
> 所有可变项均走 `${VAR}` 注入，**无硬编码主机名/IP/路径**；容器间互访一律用 compose 服务名（`postgres`、`temporal`、`minio`…）。

```yaml
# ============================================================================
# ai-dlc-l2 测试环境 —— docker-compose（单 VM）
# 依据：部署架构决策-云化与高可用-v1.md（测试简化版）+ poc-temporal/poc-langfuse 已跑通配置
# 原则：标准镜像 + 环境变量注入 + named volume（→未来 PVC）+ 健康检查，不硬编码
# ⚠️ 自研 4 容器（api/worker/sidecar/frontend）已按实际产物回填镜像/端口/env（§3.5/§5.2）；
#    真实 DB/Temporal/边车 HTTP 接线为 MVP 预留（标注「待接线」，§9）
# ============================================================================
name: ai-dlc-l2-test

x-common-env: &common-env
  TZ: Asia/Shanghai
  # Langfuse 观测上报（编排层/边车/应用层 OTLP 进 Langfuse v4）
  LANGFUSE_PUBLIC_KEY: ${LANGFUSE_PUBLIC_KEY:-}
  LANGFUSE_SECRET_KEY: ${LANGFUSE_SECRET_KEY:-}
  OTEL_EXPORTER_OTLP_ENDPOINT: ${OTEL_EXPORTER_OTLP_ENDPOINT:-http://langfuse-web:3000/api/public/otel}

services:
  # ═══════════════════════ 有状态层（4 组件，数据外置 named volume）════════════
  postgres:
    image: ${POSTGRES_IMAGE:-docker.io/postgres:16}
    container_name: dlc-postgres
    restart: always
    environment:
      POSTGRES_USER: ${POSTGRES_USER:-dlc}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-change-me}   # 🔒 必改
      POSTGRES_DB: postgres          # 维护库；业务 4 库由 init 脚本创建（§4）
      TZ: UTC
      PGTZ: UTC
    ports:
      - "5432:5432"        # 仅宿主本机；容器间走内网 postgres:5432
    volumes:
      - dlc_postgres_data:/var/lib/postgresql/data
      - ./init/01-create-databases.sh:/docker-entrypoint-initdb.d/01-create-databases.sh:ro
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U ${POSTGRES_USER:-dlc} -d postgres"]
      interval: 5s
      timeout: 5s
      retries: 12
      start_period: 10s

  clickhouse:
    image: ${CLICKHOUSE_IMAGE:-docker.io/clickhouse/clickhouse-server:25.12}
    container_name: dlc-clickhouse
    restart: always
    user: "101:101"                  # ClickHouse 官方镜像要求非 root uid
    environment:
      CLICKHOUSE_DB: default
      CLICKHOUSE_USER: ${CLICKHOUSE_USER:-clickhouse}
      CLICKHOUSE_PASSWORD: ${CLICKHOUSE_PASSWORD:-change-me}   # 🔒 必改
    ports:
      - "8123:8123"        # HTTP
      - "9000:9000"        # Native
    volumes:
      - dlc_clickhouse_data:/var/lib/clickhouse
      - dlc_clickhouse_logs:/var/log/clickhouse-server
    healthcheck:
      test: wget --no-verbose --tries=1 --spider http://localhost:8123/ping || exit 1
      interval: 5s
      timeout: 5s
      retries: 12
      start_period: 10s

  redis:
    image: ${REDIS_IMAGE:-docker.io/redis:7}
    container_name: dlc-redis
    restart: always
    command: >
      --requirepass ${REDIS_AUTH:-change-me}          # 🔒 必改
      --maxmemory-policy noeviction                   # Langfuse 队列硬要求
    ports:
      - "6379:6379"
    volumes:
      - dlc_redis_data:/data
    healthcheck:
      test: ["CMD", "redis-cli", "-a", "${REDIS_AUTH:-change-me}", "ping"]
      interval: 5s
      timeout: 5s
      retries: 12

  minio:
    image: ${MINIO_IMAGE:-cgr.dev/chainguard/minio}
    container_name: dlc-minio
    restart: always
    entrypoint: sh
    # 顶层目录即 bucket：langfuse（Langfuse 事件/媒体）+ dlc（自研产物/AC/事件）
    command: -c 'mkdir -p /data/langfuse /data/dlc && minio server --address ":9000" --console-address ":9001" /data'
    environment:
      MINIO_ROOT_USER: ${MINIO_ROOT_USER:-dlc}
      MINIO_ROOT_PASSWORD: ${MINIO_ROOT_PASSWORD:-change-me}   # 🔒 必改
    ports:
      - "9000:9000"        # S3 API（容器间走内网 http://minio:9000）
      - "9001:9001"        # Console
    volumes:
      - dlc_minio_data:/data
    healthcheck:
      test: ["CMD", "mc", "ready", "local"]
      interval: 5s
      timeout: 5s
      retries: 12
      start_period: 10s

  # ═══════════════════════ 无状态层（6 容器，可多副本/迁移 k8s）═══════════════
  temporal:
    image: ${TEMPORAL_IMAGE:-temporalio/auto-setup:1.27.0}   # ⚠️ 版本定版后锁定，见 §4.2
    container_name: dlc-temporal
    restart: always
    depends_on:
      postgres:
        condition: service_healthy
    environment:
      DB: postgres12                  # Temporal 对 PG 的方言标识（兼容 PG16，poc 已跑通）
      DB_PORT: 5432
      POSTGRES_USER: ${POSTGRES_USER:-dlc}
      POSTGRES_PWD: ${POSTGRES_PASSWORD:-change-me}
      POSTGRES_SEEDS: postgres
      DBNAME: temporal
      VISIBILITY_DBNAME: temporal_visibility
      DYNAMIC_CONFIG_FILE_PATH: config/dynamicconfig/development-sql.yaml
    ports:
      - "7233:7233"         # worker（@dlc/worker）走内网 temporal:7233；宿主仅供 tctl/temporal CLI 调试
    healthcheck:
      # TCP 探活（frontend gRPC 端口）；等价于 readinessProbe
      test: ["CMD-SHELL", "bash -c 'exec 3<>/dev/tcp/127.0.0.1/7233' || exit 1"]
      interval: 10s
      timeout: 5s
      retries: 6
      start_period: 60s               # 首次含 schema 迁移 + server 启动，给足时间

  langfuse-web:
    image: ${LANGFUSE_IMAGE:-docker.langfuse.com/langfuse/langfuse:4}
    container_name: dlc-langfuse-web
    restart: always
    depends_on: &langfuse-dep
      postgres:
        condition: service_healthy
      clickhouse:
        condition: service_healthy
      redis:
        condition: service_healthy
      minio:
        condition: service_healthy
    ports:
      - "3000:3000"                   # 对外：观测控制台 + OTLP 入口 + v2 API
    environment: &langfuse-env
      NEXTAUTH_URL: ${NEXTAUTH_URL:-http://127.0.0.1:3000}   # 改为对外访问地址（如 http://<VM-IP>:3000）
      DATABASE_URL: postgresql://${POSTGRES_USER:-dlc}:${POSTGRES_PASSWORD:-change-me}@postgres:5432/langfuse
      SALT: ${LANGFUSE_SALT:-change-me}                        # 🔒 必改；初始化后不可变
      ENCRYPTION_KEY: ${LANGFUSE_ENCRYPTION_KEY:-0000000000000000000000000000000000000000000000000000000000000000}  # 🔒 必改：openssl rand -hex 32；初始化后不可变
      TELEMETRY_ENABLED: "false"
      LANGFUSE_ENABLE_EXPERIMENTAL_FEATURES: "false"
      # v4 写入模式：dual（迁移桥接，兼容 legacy trace/observation ingestion）
      LANGFUSE_MIGRATION_V4_WRITE_MODE: ${LANGFUSE_MIGRATION_V4_WRITE_MODE:-dual}
      CLICKHOUSE_MIGRATION_URL: clickhouse://${CLICKHOUSE_USER:-clickhouse}:${CLICKHOUSE_PASSWORD:-change-me}@clickhouse:9000
      CLICKHOUSE_URL: http://${CLICKHOUSE_USER:-clickhouse}:${CLICKHOUSE_PASSWORD:-change-me}@clickhouse:8123
      CLICKHOUSE_USER: ${CLICKHOUSE_USER:-clickhouse}
      CLICKHOUSE_PASSWORD: ${CLICKHOUSE_PASSWORD:-change-me}
      CLICKHOUSE_CLUSTER_ENABLED: "false"
      # 事件/媒体先落 MinIO（容灾锚点，V-OBS-03）
      LANGFUSE_S3_EVENT_UPLOAD_BUCKET: langfuse
      LANGFUSE_S3_EVENT_UPLOAD_REGION: auto
      LANGFUSE_S3_EVENT_UPLOAD_ACCESS_KEY_ID: ${MINIO_ROOT_USER:-dlc}
      LANGFUSE_S3_EVENT_UPLOAD_SECRET_ACCESS_KEY: ${MINIO_ROOT_PASSWORD:-change-me}
      LANGFUSE_S3_EVENT_UPLOAD_ENDPOINT: http://minio:9000
      LANGFUSE_S3_EVENT_UPLOAD_FORCE_PATH_STYLE: "true"
      LANGFUSE_S3_EVENT_UPLOAD_PREFIX: events/
      LANGFUSE_S3_MEDIA_UPLOAD_BUCKET: langfuse
      LANGFUSE_S3_MEDIA_UPLOAD_REGION: auto
      LANGFUSE_S3_MEDIA_UPLOAD_ACCESS_KEY_ID: ${MINIO_ROOT_USER:-dlc}
      LANGFUSE_S3_MEDIA_UPLOAD_SECRET_ACCESS_KEY: ${MINIO_ROOT_PASSWORD:-change-me}
      LANGFUSE_S3_MEDIA_UPLOAD_ENDPOINT: http://minio:9000
      LANGFUSE_S3_MEDIA_UPLOAD_FORCE_PATH_STYLE: "true"
      LANGFUSE_S3_MEDIA_UPLOAD_PREFIX: media/
      REDIS_HOST: redis
      REDIS_PORT: 6379
      REDIS_AUTH: ${REDIS_AUTH:-change-me}
      LANGFUSE_BULLMQ_SKIP_REDIS_VERSION_CHECK: "false"
      NEXTAUTH_SECRET: ${NEXTAUTH_SECRET:-change-me}   # 🔒 必改
      # 首启初始化：自动建 org/project/user，API key 固定便于编排层/边车注入（正式测试改默认值）
      LANGFUSE_INIT_ORG_ID: ${LANGFUSE_INIT_ORG_ID:-org-ai-dlc-l2}
      LANGFUSE_INIT_ORG_NAME: ${LANGFUSE_INIT_ORG_NAME:-ai-dlc-l2}
      LANGFUSE_INIT_PROJECT_ID: ${LANGFUSE_INIT_PROJECT_ID:-project-ai-dlc-l2}
      LANGFUSE_INIT_PROJECT_NAME: ${LANGFUSE_INIT_PROJECT_NAME:-ai-dlc-l2}
      LANGFUSE_INIT_PROJECT_PUBLIC_KEY: ${LANGFUSE_INIT_PROJECT_PUBLIC_KEY:-pk-lf-0000000000}   # 🔒 必改
      LANGFUSE_INIT_PROJECT_SECRET_KEY: ${LANGFUSE_INIT_PROJECT_SECRET_KEY:-sk-lf-0000000000}   # 🔒 必改
      LANGFUSE_INIT_USER_EMAIL: ${LANGFUSE_INIT_USER_EMAIL:-admin@example.com}
      LANGFUSE_INIT_USER_NAME: ${LANGFUSE_INIT_USER_NAME:-admin}
      LANGFUSE_INIT_USER_PASSWORD: ${LANGFUSE_INIT_USER_PASSWORD:-change-me}   # 🔒 必改
    healthcheck:
      test: ["CMD-SHELL", "wget --no-verbose --tries=1 --spider http://127.0.0.1:3000/api/public/health || exit 1"]
      interval: 10s
      timeout: 5s
      retries: 12
      start_period: 30s               # 首启含 prisma migrate（langfuse 库）

  langfuse-worker:
    image: ${LANGFUSE_WORKER_IMAGE:-docker.langfuse.com/langfuse/langfuse-worker:4}
    container_name: dlc-langfuse-worker
    restart: always
    depends_on: *langfuse-dep
    environment: *langfuse-env
    ports:
      - "3030:3030"         # 仅供宿主调试/探活
    # healthcheck: 待 Langfuse worker 健康端点确认后回填（depends_on 已保证依赖先健康）

  # ──────────────────── 自研容器（已按实际产物回填，§3.5/§5.2）─────────────────
  api:
    image: ${API_IMAGE:-ai-dlc-l2/api:test}
    container_name: dlc-api
    restart: always
    depends_on:
      postgres:
        condition: service_healthy   # MVP 内存实现未真正用 DB；保留依赖以对齐设计（§9 待接线）
      sidecar:
        condition: service_started   # MVP 用 MockToolExecutor 不实际调用；集成阶段启用 SidecarHttpClient
    environment:
      # Fastify 控制面（@dlc/api，8 路由；组合根 assemble() 装配 P1~P5+observability）
      PORT: ${API_PORT:-3000}
      # 边车：真实 SidecarHttpClient 待集成（MVP 用进程内 MockToolExecutor，本变量为预留）
      DLC_SIDECAR_BASE: ${DLC_SIDECAR_BASE:-http://sidecar:8000}
      # ⚠️ 以下为设计预留：MVP 各编排模块内存实现（InMemoryStorage 等），集成阶段启用
      DATABASE_URL: postgresql://${POSTGRES_USER:-dlc}:${POSTGRES_PASSWORD:-change-me}@postgres:5432/dlc  # 待接线
      S3_ENDPOINT: http://minio:9000                            # 待接线（产物/AC/事件对象存储，Claim Check）
      S3_ACCESS_KEY_ID: ${MINIO_ROOT_USER:-dlc}                 # 待接线
      S3_SECRET_ACCESS_KEY: ${MINIO_ROOT_PASSWORD:-change-me}   # 待接线
      S3_BUCKET: dlc                                            # 待接线
      <<: *common-env
    # 端口：容器内 3000；宿主 3000 已被 langfuse-web（对外）占用 → 不映射宿主端口，容器间走内网 api:3000。
    # 需要宿主调试控制面时加映射 127.0.0.1:3010:3000（与 langfuse-web 宿主 3000 不冲突）。
    healthcheck:
      test: ["CMD-SHELL", "wget -qO- http://127.0.0.1:3000/api/v1/health >/dev/null 2>&1 || exit 1"]
      interval: 10s
      timeout: 5s
      retries: 6
      start_period: 20s

  worker:
    image: ${WORKER_IMAGE:-ai-dlc-l2/worker:test}
    container_name: dlc-worker
    restart: always
    depends_on:
      temporal:
        condition: service_healthy
    environment:
      # @dlc/worker（Temporal worker）：当前为骨架（仅占位导出），真实 worker/Activity 接线待集成。
      # MVP 执行链为 api 进程内 FlowEngineImpl（内存状态机），本容器可先不启动或空跑占位。
      TEMPORAL_ADDRESS: temporal:7233                           # 待接线
      TEMPORAL_NAMESPACE: ${TEMPORAL_NAMESPACE:-default}
      <<: *common-env
    # 无 HTTP 端口；仅内网 gRPC（temporal:7233，待接线）。骨架无健康端点，不设 healthcheck。

  sidecar:
    image: ${SIDECAR_IMAGE:-ai-dlc-l2/sidecar:test}
    container_name: dlc-sidecar
    restart: always
    # depends_on：MVP 无硬依赖（MockExecutor 无状态、无外部 IO）；OpenHands/LLM 接线留集成阶段
    environment:
      DLC_MODEL_TEMPLATE: ${DLC_MODEL_TEMPLATE:-deepseek-v4-flash}   # /v1/health 断言（防模型连接漂移）
      DLC_EXECUTOR: ${DLC_EXECUTOR:-mock}                            # mock | openhands（openhands 为桩，待集成）
      DLC_MOCK_RESULT_STATUS: ${DLC_MOCK_RESULT_STATUS:-}             # 测试接缝：SUCCESS/FAILED/GATE_BLOCKED/NEEDS_REVIEW（留空=SUCCESS）
      <<: *common-env
    command: ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "${SIDECAR_PORT:-8000}"]
    ports:
      - "${SIDECAR_PORT:-8000}:${SIDECAR_PORT:-8000}"   # 仅供宿主调试；api 走内网 sidecar:8000（待接线）
    volumes:
      # 可选（默认注释掉）：对话事件持久化卷 —— 便于「进程重启后断点续跑」验证（FR-08 待集成，MVP 不挂）。
      # - dlc_sidecar_persistence:/data
    healthcheck:
      test: ["CMD-SHELL", "wget -qO- http://127.0.0.1:${SIDECAR_PORT:-8000}/v1/health >/dev/null 2>&1 || exit 1"]
      interval: 10s
      timeout: 5s
      retries: 6
      start_period: 15s

  frontend:
    image: ${FRONTEND_IMAGE:-ai-dlc-l2/frontend:test}
    container_name: dlc-frontend
    restart: always
    depends_on:
      api:
        condition: service_healthy
    # DLC_API_BASE 为构建期注入（.umirc.ts define，见 §3.5④/§5.2），运行时无环境变量
    ports:
      - "80:80"                                                 # 对外：SPA 静态资源（可选 /api 反代到 api:3000，§3.6）
    healthcheck:
      test: ["CMD-SHELL", "wget -qO- http://127.0.0.1/ >/dev/null 2>&1 || exit 1"]
      interval: 10s
      timeout: 5s
      retries: 6
      start_period: 10s

# ═══════════════════════ 数据卷（named volume → k8s PVC）═════════════════════
volumes:
  dlc_postgres_data:        # postgres 数据（4 库）
  dlc_clickhouse_data:      # clickhouse 分析数据
  dlc_clickhouse_logs:      # clickhouse 日志（可选保留，便于排障）
  dlc_redis_data:           # redis dump.rdb
  dlc_minio_data:           # minio 对象（langfuse + dlc buckets）
  dlc_sidecar_persistence:  # 可选：边车对话事件（默认未挂，见 sidecar 服务注释）
```

### 3.5 自研容器镜像构建（Dockerfile 思路，按实际产物回填）

> 四个自研产物的构建方式如下（**思路级**，`sdlc-platform` 仓库当前未内置 Dockerfile，由部署环节补齐）；每个镜像都遵循「标准镜像 + env 注入 + 健康检查」的 D5 原则，可直接进 compose / k8s。
> ⚠️ **Node 版本**：pnpm workspace（api/worker）根 `package.json` engines 要求 **node ≥ 24.0.0**（pnpm@8.15.9）。任务约定「node:20-alpine 思路」，但 **20 不满足 engines，pnpm install 会被拦截**——实际构建请用 **node:24-alpine**（或先放宽 engines）。前端（apps/web）为独立 npm 工程，volta 固定 Node 20，用 node:20-alpine 即可。

**① api（@dlc/api 控制面，pnpm workspace 构建）**

```dockerfile
FROM node:24-alpine AS build
RUN corepack enable && corepack prepare pnpm@8.15.9 --activate
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json turbo.json ./
COPY packages/contracts packages/contracts
COPY packages/contracts-internal packages/contracts-internal
COPY packages/orc-flow packages/orc-flow
COPY packages/orc-gate packages/orc-gate
COPY packages/orc-human packages/orc-human
COPY packages/orc-artifact packages/orc-artifact
COPY packages/orc-config packages/orc-config
COPY packages/observability packages/observability
COPY packages/api packages/api
RUN pnpm install --frozen-lockfile && pnpm --filter @dlc/api build

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
EXPOSE 3000
# ⚠️ @dlc/api 当前 buildApp 只构建不监听（测试走 fastify.inject），需补监听入口
# （如 packages/api/src/server.ts：await buildApp({logger:true}).listen({port:PORT,host:'0.0.0.0'})）
CMD ["node", "packages/api/dist/server.js"]
```

**② worker（@dlc/worker，Temporal worker 骨架）**

同 api 的 pnpm workspace 构建（worker 仅依赖 `@dlc/contracts`），运行 `CMD ["node","packages/worker/dist/index.js"]`。
⚠️ 当前为**占位骨架**（仅导出包名/版本），真实 Temporal worker/Activity/心跳重试待集成（§9）；镜像可构建，MVP 可不部署该容器。

**③ sidecar（Python 边车）**

```dockerfile
FROM python:3.10-slim
WORKDIR /app
# 保留 packages/ 前缀布局：app/_contracts.py 经相对路径（../../contracts/src/generated）
# 引用冻结契约 generated.py，目录结构错位会导致 sys.path 注入失效
COPY packages/contracts packages/contracts
COPY packages/sidecar packages/sidecar
WORKDIR /app/packages/sidecar
RUN pip install --no-cache-dir -r requirements.txt
EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
```

> requirements.txt（实际产物）：运行依赖 `fastapi==0.141.1` / `uvicorn==0.52.4` / `pydantic==2.13.5`；`httpx` / `pytest` 为测试依赖，镜像内可剔除。

**④ frontend（Umi Max → nginx）**

```dockerfile
FROM node:20-alpine AS build        # 独立 npm 工程（volta 固定 Node 20），非 pnpm workspace
WORKDIR /app
COPY apps/web/package.json apps/web/package-lock.json ./
RUN npm ci
COPY apps/web ./
ARG DLC_API_BASE=http://api:3000    # 构建期注入（.umirc.ts define 静态替换；同源反代时传空）
ENV DLC_API_BASE=$DLC_API_BASE
RUN npm run build                   # → dist/

FROM nginx:alpine
COPY --from=build /app/dist /usr/share/nginx/html
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
```

### 3.6 前端 ↔ 控制面调用方式（同源 or 跨域）

- 前端 `dist` 为纯静态 SPA，运行时经 `DLC_API_BASE`（**构建期**静态注入，见 `.umirc.ts` define）直连 `@dlc/api`。
- **测试环境推荐 nginx 反代 `/api` → `api:3000`**（同源，免 CORS）：`location /api { proxy_pass http://api:3000; }`，此时 `DLC_API_BASE` 构建为同源（空/根路径）。
- 若走跨域直连（`DLC_API_BASE=http://<VM-IP>:3000`）：**@dlc/api 的 CORS 为集成阶段 TODO**（api REPORT §7），需先补 CORS 或走反代，否则浏览器拦截。
- 多环境路由（`$cookie_frontend_tag`，见 `前端多环境路由-实施说明.md`）：为 k8s 阶段的多分支前端方案；测试环境单 VM 仅 1 个 frontend 容器，SPA 内 TagSwitcher 种 cookie 机制已具备，router nginx 接线留集成/k8s 阶段。

---

## 4. Postgres 分库初始化（4 库）

### 4.1 建库脚本 `deploy/init/01-create-databases.sh`

由官方 postgres 镜像在**首次初始化空数据卷**时自动执行（`/docker-entrypoint-initdb.d/`），幂等、可重复执行；容器重启不重复执行。

```bash
#!/bin/bash
# ai-dlc-l2 测试环境 —— Postgres 分库初始化（4 库）
# 执行时机：postgres 首次初始化空卷时（docker-entrypoint-initdb.d）；幂等
# 分库：temporal / temporal_visibility / langfuse / dlc
set -euo pipefail

psql -v ON_ERROR_STOP=1 --username "${POSTGRES_USER}" --dbname postgres <<-EOSQL
    SELECT 'CREATE DATABASE temporal'            WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'temporal')\gexec
    SELECT 'CREATE DATABASE temporal_visibility' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'temporal_visibility')\gexec
    SELECT 'CREATE DATABASE langfuse'            WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'langfuse')\gexec
    SELECT 'CREATE DATABASE dlc'                 WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'dlc')\gexec
EOSQL

echo "[init] 4 数据库检查/创建完成：temporal, temporal_visibility, langfuse, dlc"
```

**库职责与迁移归属**：

| 数据库 | 归属组件 | Schema 迁移方式 |
|--------|---------|----------------|
| `temporal` | Temporal server | **`temporalio/auto-setup` 镜像内 temporal-sql-tool**（见 4.2） |
| `temporal_visibility` | Temporal visibility | 同上（`VISIBILITY_DBNAME`） |
| `langfuse` | Langfuse web/worker | Langfuse 镜像 entrypoint 自动执行 `prisma migrate`（首启） |
| `dlc` | 自研编排层（读模型/审计/配置/事件表） | **MVP 各编排模块为内存实现（InMemoryStorage 等），dlc 库暂无表**；真实 DB 接线及迁移方式（启动迁移脚本 or 手动 SQL）待集成阶段定（§9） |

> ⚠️ 已有旧卷时 init 脚本不会执行：手动执行一次
> `docker exec dlc-postgres psql -U dlc -d postgres -f /docker-entrypoint-initdb.d/01-create-databases.sh`（或 `docker compose up -d` 前对旧卷手动跑脚本）。

### 4.2 Temporal schema 迁移（temporal-sql-tool / auto-setup）

- `temporalio/auto-setup` 镜像内置 `temporal-sql-tool`，启动时自动对 `DBNAME=temporal` 与 `VISIBILITY_DBNAME=temporal_visibility` 执行 **setup-schema + update-schema（版本化迁移）**，无需手工步骤；`depends_on: postgres: service_healthy` 保证库已就绪。
- **升级 Temporal 版本**时，直接用新版本 auto-setup 镜像重启即自动跑增量迁移（先备份，见 §7）。
- 手动重跑（排障/特殊场景）：
  ```bash
  docker exec dlc-temporal temporal-sql-tool --plugin postgres --ep postgres -p 5432 \
    -u dlc -pw '<POSTGRES_PASSWORD>' setup-schema -v 0.0
  docker exec dlc-temporal temporal-sql-tool --plugin postgres --ep postgres -p 5432 \
    -u dlc -pw '<POSTGRES_PASSWORD>' update-schema -d "$(find /etc/temporal -path '*postgresql*/versioned' -type d | head -1)"
  ```
- ⚠️ 高级可见性说明：独立 `temporal_visibility` 库面向 Postgres 高级可见性；若所用 Temporal 版本内置 server 配置仍把 visibility 读路径指向默认库，则 visibility 表会落在 `temporal` 库内，`temporal_visibility` 保留备用即可——以 auto-setup 实际落表为准（验证命令见 §6）。

---

## 5. 环境变量清单（.env 模板）

> 复制为 `deploy/.env`。**所有标 🔒 的项为密钥，必须修改**（至少改一次，禁止默认值进入任何非本机环境）。
> ⚠️ Langfuse 的 `SALT`/`ENCRYPTION_KEY` 与 `LANGFUSE_INIT_*` 一旦初始化后**不可再变**（变更会导致既有加密数据不可读）。

```bash
# ===== ai-dlc-l2 测试环境 .env（cp .env.example .env 后修改）=====

# ---- 通用 ----
TZ=Asia/Shanghai

# ---- Postgres（统一分库；业务 4 库由 init 脚本自动建，无需在此声明）----
POSTGRES_USER=dlc
POSTGRES_PASSWORD=change-me            # 🔒 必改；避免 @ : / 等 URL 特殊字符（DATABASE_URL 用）

# ---- ClickHouse（Langfuse 分析库）----
CLICKHOUSE_USER=clickhouse
CLICKHOUSE_PASSWORD=change-me          # 🔒 必改

# ---- Redis（Langfuse 队列，noeviction）----
REDIS_AUTH=change-me                   # 🔒 必改

# ---- MinIO（S3 兼容；langfuse + dlc 两个 bucket）----
MINIO_ROOT_USER=dlc
MINIO_ROOT_PASSWORD=change-me          # 🔒 必改

# ---- Langfuse（观测/eval 底座）----
NEXTAUTH_URL=http://127.0.0.1:3000     # 改为对外访问地址（如 http://<VM-IP>:3000），否则登录回调失败
NEXTAUTH_SECRET=change-me              # 🔒 必改
LANGFUSE_SALT=change-me                # 🔒 必改；初始化后不可变
LANGFUSE_ENCRYPTION_KEY=0000000000000000000000000000000000000000000000000000000000000000  # 🔒 必改：openssl rand -hex 32；初始化后不可变
LANGFUSE_MIGRATION_V4_WRITE_MODE=dual
LANGFUSE_INIT_ORG_ID=org-ai-dlc-l2
LANGFUSE_INIT_PROJECT_ID=project-ai-dlc-l2
LANGFUSE_INIT_PROJECT_PUBLIC_KEY=pk-lf-0000000000   # 🔒 必改；与 api/sidecar 的 LANGFUSE_PUBLIC_KEY 保持一致
LANGFUSE_INIT_PROJECT_SECRET_KEY=sk-lf-0000000000   # 🔒 必改
LANGFUSE_INIT_USER_EMAIL=admin@example.com
LANGFUSE_INIT_USER_NAME=admin
LANGFUSE_INIT_USER_PASSWORD=change-me  # 🔒 必改

# ---- 自研容器（已按实际产物回填，§3.5 镜像思路 / §5.2 环境变量表）----
# 镜像
API_IMAGE=ai-dlc-l2/api:test
WORKER_IMAGE=ai-dlc-l2/worker:test
SIDECAR_IMAGE=ai-dlc-l2/sidecar:test
FRONTEND_IMAGE=ai-dlc-l2/frontend:test
# 端口
API_PORT=3000                                    # @dlc/api Fastify 控制面（容器内 3000；宿主不映射，见 §3）
SIDECAR_PORT=8000                                # Python 边车（FastAPI/uvicorn）
# frontend 固定宿主 80（nginx）
# 编排层 → 边车（MVP 用进程内 MockToolExecutor，真实 SidecarHttpClient 待接线，此变量为预留）
DLC_SIDECAR_BASE=http://sidecar:8000
# 前端 → 控制面（构建期注入 .umirc.ts define；同源反代时构建为空，见 §3.6）
DLC_API_BASE=http://api:3000
# 边车（M-TOOL-01）
DLC_MODEL_TEMPLATE=deepseek-v4-flash            # /v1/health 断言；按实际模型模板 id 填
DLC_EXECUTOR=mock                               # mock | openhands（openhands 为 SDK 桩，待集成）
DLC_MOCK_RESULT_STATUS=                         # 测试接缝：SUCCESS/FAILED/GATE_BLOCKED/NEEDS_REVIEW（留空=SUCCESS）
# Temporal（worker 骨架预留，待接线）
TEMPORAL_NAMESPACE=default
# Langfuse 上报（MVP observability 为 MemoryJsonlSink，OTLP 上报待集成；变量保留）
LANGFUSE_PUBLIC_KEY=pk-lf-0000000000             # 与 LANGFUSE_INIT_PROJECT_PUBLIC_KEY 一致
LANGFUSE_SECRET_KEY=sk-lf-0000000000
OTEL_EXPORTER_OTLP_ENDPOINT=http://langfuse-web:3000/api/public/otel
# 镜像版本（定版后锁定）
TEMPORAL_IMAGE=temporalio/auto-setup:1.27.0      # ⚠️ 定版后固定
```

### 5.2 自研容器环境变量表（按实际产物）

| 变量 | 容器 | 默认值 | 说明 |
|------|------|--------|------|
| `PORT` | api | `3000` | Fastify 监听端口（容器内 0.0.0.0:3000） |
| `DLC_SIDECAR_BASE` | api | `http://sidecar:8000` | 边车基址；真实 SidecarHttpClient 待接线（MVP 用 MockToolExecutor，不生效） |
| `DATABASE_URL` | api | `postgresql://…@postgres:5432/dlc` | 预留：MVP 内存实现（InMemoryStorage），集成阶段启用 |
| `S3_ENDPOINT` / `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` / `S3_BUCKET` | api | `http://minio:9000` / `dlc` | 预留：产物/AC/事件对象存储（Claim Check），MVP 内存实现，集成阶段启用 |
| `DLC_MODEL_TEMPLATE` | sidecar | `deepseek-v4-flash` | `/v1/health` 返回 modelTemplate（缺失 → null + warning，防模型连接漂移） |
| `DLC_EXECUTOR` | sidecar | `mock` | 执行器：`mock`（确定性）/ `openhands`（SDK 桩，待集成）；每次调用读环境变量 |
| `DLC_MOCK_RESULT_STATUS` | sidecar | 空（=SUCCESS） | 测试接缝：`SUCCESS/FAILED/GATE_BLOCKED/NEEDS_REVIEW`（集成验证 AT-6 四值业务状态用） |
| `DLC_API_BASE` | frontend | `http://api:3000` | **构建期**注入（.umirc.ts define），业务代码经 `src/utils/request.ts` 读取 |
| `TEMPORAL_ADDRESS` / `TEMPORAL_NAMESPACE` | worker | `temporal:7233` / `default` | 预留：worker 骨架，真实接线待集成 |
| `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` / `OTEL_EXPORTER_OTLP_ENDPOINT` | api / sidecar（common-env） | langfuse-web:3000/api/public/otel | 预留：MVP observability=MemoryJsonlSink（不落盘），OTLP 上报待集成 |

**密钥生成参考**：`openssl rand -hex 32`（ENCRYPTION_KEY）；其余用 `openssl rand -base64 24`。

---

## 6. 部署步骤

### 6.1 目录结构（建议）

```
deploy/
├── docker-compose.yml
├── .env.example           # 模板（§5）
├── .env                   # 实际配置（不入库）
├── init/
│   └── 01-create-databases.sh   # §4.1
└── scripts/
    ├── verify.sh          # 健康验证（§6.4）
    └── backup.sh          # 备份（§7）
```

### 6.2 步骤

```bash
# 0) 前置检查（一次性）
docker version --format '{{.Server.Version}}'    # ≥ 24
docker compose version                            # 需 compose v2（docker compose 子命令）
free -g && df -h                                  # 建议 ≥8C16G、磁盘 ≥60G（镜像+卷+备份）
# 端口占用检查（与 poc 冲突时先停 poc）：
#   5432(poc-temporal) / 3000(langfuse-web 对外，dlc-api 仅容器内 3000 不占宿主) / 6379 / 9000 / 9001 / 8123 / 7233 / 3030 / 8000 / 80
lsof -iTCP:5432 -iTCP:3000 -iTCP:7233 -sTCP:LISTEN || true

# 1) 获取部署产物（仓库地址待回填）
git clone <内网git仓库>/ai-dlc-l2.git && cd ai-dlc-l2/deploy

# 2) 配置环境变量
cp .env.example .env
vim .env          # 修改所有 🔒 密钥项（§5）

# 3) 启动（有状态先起、等健康后无状态跟进，depends_on 已编排；首次含建库+迁移，约 2~5 分钟）
docker compose up -d

# 4) 验证健康（见 6.4）
docker compose ps
```

### 6.3 首次启动的自动初始化（无需手工执行）

| 步骤 | 由谁完成 | 时机 |
|------|---------|------|
| 建 4 库 | postgres init 脚本（§4.1） | postgres 首启 |
| Temporal schema（temporal/temporal_visibility） | auto-setup（temporal-sql-tool，§4.2） | temporal 首启 |
| Langfuse schema + org/project/user 初始化 | langfuse-web entrypoint（prisma migrate + LANGFUSE_INIT_*） | langfuse-web 首启 |
| dlc 业务库 schema | **MVP 各编排模块为内存实现（InMemoryStorage 等），无表可迁**；真实 DB 接线及迁移方式待集成阶段（§9） | 集成阶段（api 首启） |
| MinIO buckets（langfuse/dlc） | minio entrypoint `mkdir -p` | minio 首启 |

### 6.4 健康验证清单

```bash
# 全部服务状态（期望：所有容器 healthy 或 running）
docker compose ps --format 'table {{.Name}}\t{{.Status}}'

# 有状态
docker exec dlc-postgres pg_isready -U dlc -d postgres                      # postgres
curl -s http://127.0.0.1:8123/ping                                          # clickhouse → OK
docker exec dlc-redis redis-cli -a "$REDIS_AUTH" ping                       # redis → PONG
docker exec dlc-minio mc ready local                                        # minio

# 无状态
docker exec dlc-temporal bash -c 'exec 3<>/dev/tcp/127.0.0.1/7233 && echo TCP-OK'   # temporal
curl -s http://127.0.0.1:3000/api/public/health                             # langfuse-web
curl -s http://127.0.0.1:8000/v1/health                                     # sidecar（FastAPI /v1/health，M-TOOL-01）
docker exec dlc-api wget -qO- http://127.0.0.1:3000/api/v1/health           # api（@dlc/api 控制面；宿主 3000 被 langfuse-web 占用，走容器内自检）
curl -s http://127.0.0.1/                                                  # frontend（nginx 静态页 200）
# worker 骨架无健康端点：docker compose ps 看状态 running 即可（真实 Temporal 接线待集成）
```

### 6.5 分库与迁移结果验证

```bash
# 4 库就绪（期望：dlc / langfuse / postgres / temporal / temporal_visibility）
docker exec dlc-postgres psql -U dlc -d postgres -c '\l'

# Temporal 主库 schema（auto-setup 已建表：executions / history_node / ...）
docker exec dlc-postgres psql -U dlc -d temporal -c '\dt' | head

# Langfuse 库 schema（prisma 已迁移：users / projects / traces / observations ...）
docker exec dlc-postgres psql -U dlc -d langfuse -c '\dt' | head

# Langfuse 初始化账号登录 http://<VM-IP>:3000（LANGFUSE_INIT_USER_EMAIL/PASSWORD）
# MinIO Console http://<VM-IP>:9001（MINIO_ROOT_USER/PASSWORD），确认 langfuse/dlc bucket
# （注：若 9000/9001 绑定 127.0.0.1，则用 SSH 隧道或临时改 0.0.0.0 访问）
```

### 6.6 常见排障

| 现象 | 排查 |
|------|------|
| `langfuse-web` 反复重启 | 查 `docker compose logs langfuse-web`：多为 DATABASE_URL/CLICKHOUSE_URL 密码特殊字符、ENCRYPTION_KEY 非 32 字节 hex |
| `temporal` 起不来 | 4 库未建（旧卷未跑 init）→ 手动执行 §4.1 脚本后 `docker compose restart temporal`；或 POSTGRES_PWD 错误 |
| `clickhouse` 权限错误 | `user: "101:101"` 必须保留（官方镜像要求） |
| Langfuse 登录回调失败 | `NEXTAUTH_URL` 必须为浏览器实际访问地址 |
| 端口冲突 | 与 poc 环境（5432/3000 等）冲突 → 先停 poc 或改 .env/映射 |
| 改 `ENCRYPTION_KEY`/`SALT` 后数据异常 | 这两个值初始化后不可变；变更需重建 langfuse 库（数据不可读） |

---

## 7. 数据备份与恢复

**备份对象**：4 个有状态组件的数据卷（5 个 named volume）+ `.env`（配置单独备份，含密钥）。
**原则**：逻辑备份（可跨机器/版本迁移）优先；卷级 tar 作为补充（建议短暂停服保证一致性）。

### 7.1 Postgres（最重要：Temporal 事件历史 + 全部业务库）

```bash
mkdir -p /backup/dlc/postgres
for db in temporal temporal_visibility langfuse dlc; do
  docker exec dlc-postgres pg_dump -U dlc -d "$db" > "/backup/dlc/postgres/${db}.dump"
done
# 建议 cron（每日 02:00）：
# 0 2 * * * /opt/ai-dlc-l2/deploy/scripts/backup.sh >> /var/log/dlc-backup.log 2>&1
```

**恢复**（示例：恢复 dlc 库）：
```bash
docker exec -i dlc-postgres psql -U dlc -d dlc < /backup/dlc/postgres/dlc.dump
# 恢复 temporal 前先停 temporal：docker compose stop temporal
docker exec -i dlc-postgres psql -U dlc -d temporal < /backup/dlc/postgres/temporal.dump
docker compose start temporal
```

### 7.2 ClickHouse

```bash
# 方式一（推荐）：clickhouse-backup 工具（https://github.com/Altinity/clickhouse-backup）
#   容器外跑：clickhouse-backup create --config ...（指向 127.0.0.1:9000 + 凭据）
# 方式二：卷级 tar（先短暂停服保证一致性）
docker compose stop clickhouse
docker run --rm -v dlc_clickhouse_data:/data -v /backup:/backup alpine \
  tar czf /backup/dlc/clickhouse-data.tar.gz -C /data .
docker compose start clickhouse
```

**恢复**：方式一 `clickhouse-backup restore <name>`；方式二解包回卷后重启（注意 uid 101:101）。

### 7.3 Redis

```bash
docker exec dlc-redis redis-cli -a "$REDIS_AUTH" BGSAVE   # 触发持久化
sleep 2
docker run --rm -v dlc_redis_data:/data -v /backup:/backup alpine \
  sh -c 'cp /data/dump.rdb /backup/dlc/redis-dump.rdb'
```

**恢复**：停 redis → 将 dump.rdb 覆盖回 `dlc_redis_data` 卷 → 启动（重启后自动 load）。

### 7.4 MinIO

```bash
mc alias set dlc http://127.0.0.1:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD"
mc mirror --overwrite dlc/dlc      /backup/dlc/minio/dlc
mc mirror --overwrite dlc/langfuse /backup/dlc/minio/langfuse
```

**恢复**：`mc mirror --overwrite /backup/dlc/minio/dlc dlc/dlc`（反向）。
> 云化后 MinIO 由云 S3 替代（11 个 9 + 版本化 + 跨区复制，容灾锚点），备份策略随迁移调整。

### 7.5 整体恢复演练建议

每月一次「删库/删卷 → 从备份全量恢复」演练，验证 §7.1~7.4 脚本可用；恢复顺序：有状态（pg→ch→redis→minio）→ 无状态（auto-setup 自动补迁移）。

---

## 8. compose → k8s 迁移对照

> 测试环境即 k8s 迁移的**预演场**：标准镜像 + env 注入 + named volume + 健康检查，四要素一一对应，无硬编码，因此迁移主要是「把 compose 声明翻译成 k8s 清单」。

### 8.1 通用映射

| compose 配置 | k8s 对应资源 | 说明 |
|--------------|-------------|------|
| `service`（容器定义） | **Deployment**（无状态）/ **StatefulSet**（有状态） | 有状态用 StatefulSet + 稳定网络标识 |
| `image:` | `containers[].image` | 标准镜像直接复用，无需改造 |
| `environment:`（${VAR} 注入） | **ConfigMap**（非密钥）+ **Secret**（密钥），`envFrom` | .env 拆成明文/密钥两份 |
| `ports:` | **Service**（ClusterIP）+ **Ingress**（UI：langfuse-web、frontend） | 容器间互访改 Service DNS |
| named volume | **PVC**（`dlc_postgres_data` → `postgres-pvc` 等） | 存储类按机房选 hostPath/NFS/CSI |
| `healthcheck` | `readinessProbe` / `livenessProbe` | 同命令/同端口，直接平移 |
| `depends_on: condition: service_healthy` | `initContainers`（wait-for 依赖）+ readiness 门控 | 无状态启动顺序 |
| `restart: always` | `restartPolicy: Always`（默认）+ `replicas` | 无状态多副本，配 HPA |
| 服务名互访（无硬编码 IP） | k8s Service DNS（`postgres` → `postgres.<ns>.svc`） | 命名一致则代码零改动 |
| init 建库脚本（initdb.d） | **Job**（一次性建库）或 initContainer | §4.1 脚本原样打包进 Job |
| 单 VM 资源 | `resources.requests/limits` | 无状态按测试压测值设 requests |
| 网络分段（默认单网） | NetworkPolicy / namespace 隔离（可选） | 数据子网/应用子网对齐云化决策 |

### 8.2 逐组件映射

| # | 组件 | k8s 形态 | PVC | Service / 探针 | 备注 |
|---|------|---------|-----|---------------|------|
| 1 | postgres | StatefulSet | `postgres-data`（4 库共用 1 卷或分卷） | ClusterIP:5432；readiness=pg_isready | 云化后拆 RDS MySQL（temporal+dlc）/ RDS PG（langfuse） |
| 2 | clickhouse | StatefulSet | `clickhouse-data`(+logs) | ClusterIP:8123/9000；readiness=/ping | 云化后 ClickHouse Cloud/BYOC |
| 3 | redis | StatefulSet | `redis-data` | ClusterIP:6379；readiness=redis-cli ping | 云化后 ElastiCache |
| 4 | minio | StatefulSet | `minio-data` | ClusterIP:9000；readiness=`mc ready` | 云化后云 S3；bucket 创建改 initContainer/Job |
| 5 | temporal | Deployment（server 内置 frontend/history/matching 多进程） | —（无状态） | ClusterIP:7233；readiness=TCP | 升级用 auto-setup 跑迁移；多副本时 numHistoryShards 首期定死（FR-10） |
| 6 | langfuse-web | Deployment | — | ClusterIP:3000 + Ingress；readiness=/api/public/health | 云化后仍自托管（Langfuse Cloud 闭源不选） |
| 7 | langfuse-worker | Deployment | — | 无对外端口 | 与 web 同一 ConfigMap/Secret |
| 8 | api | Deployment（多副本） | — | ClusterIP:3000 + Ingress（可选）；readiness=/api/v1/health | 控制面组合根；MVP 内存状态机，多副本写入侧依赖 DB 租约/唯一写者（FR-01，集成阶段） |
| 9 | worker | Deployment | — | 无 HTTP；gRPC→temporal:7233（待接线） | ⚠️ 骨架：真实 Temporal worker/Activity 待集成；MVP 可不开（api 内存 FlowEngine） |
| 10 | sidecar | Deployment（按 projectId 分片，HPA） | 可选 PVC/emptyDir（对话事件，FR-08 待集成） | ClusterIP:8000；readiness=/v1/health | MVP MockExecutor 无状态；OpenHands/LLM 待集成 |
| 11 | frontend | Deployment（多副本） | — | ClusterIP:80 + Ingress；readiness=GET / | 对外唯一入口（SPA）；多环境路由见 `前端多环境路由-实施说明.md` |

### 8.3 迁移步骤（k8s 落地时）

1. 用 §8.1 表把 `docker-compose.yml` 逐条翻译为 Deployment/StatefulSet/Service/PVC/ConfigMap/Secret 清单（模板化，env 走 ConfigMap+Secret）。
2. 有状态组件先建（PVC + StatefulSet），无状态 Deployment 依赖 readiness 门控。
3. UI（langfuse-web/frontend）接 Ingress；`NEXTAUTH_URL`/`DLC_API_BASE`（frontend 构建期注入）改为 k8s 域名。
4. 云化差异按部署决策 v1 替换（§8.2 备注列）。
5. 校验：`kubectl apply -f deploy/k8s/` → 同一份 §6.4 验证清单走一遍。

---

## 9. ⚠️ 备注（必须阅读）

> **本文档是部署蓝本而非最终定稿**；自研 4 容器（api/worker/sidecar/frontend）的镜像构建思路（§3.5）、端口（3000/8000/80）、环境变量表（§5.2）、依赖关系与 MVP 现状已按实际开发产物对齐。**以下仍待接线/定稿**：

1. **真实接线状态**：
   - ✅ **api → Postgres**：读模型（project_snapshot）/配置（flow_template）/产物元数据（artifact_meta）/审计（audit_log）四表已接（`assemble({ databaseUrl })`），**S3/MinIO 产物内容 + dlc 库 schema 迁移方式仍待定**。
   - ✅ **api → 真实边车**：`SidecarHttpClient` 已下沉 `@dlc/tool-client` 共享包，`assemble({ sidecarBaseUrl })` 切换真实 HTTP 执行体。
   - ✅ **worker → 真实 Temporal**：worker server.ts + workflow/activity + REJECT_DUPLICATE 防双跑已接（`node dist/server.js`）。
   - ✅ **边车 → OpenHands Agent Server**：`DLC_EXECUTOR=openhands` 经 Agent Server REST 驱动（沙箱 + 多步工具 + 事件流 + hooks），非 SDK 桩。
   - ⏳ **Langfuse OTLP**：observability 为 MemoryJsonlSink（不落盘），OTLP 上报待集成。
2. **OpenHands 可靠性（自部署开源中间件的可用性应对）**：
   - **镜像版本锁定**：`OPENHANDS_IMAGE` 不用 `latest`，锁定具体 tag（REST API/工具注册名会随版本变化，升级走验证流程）。
   - **健康检查 + 重启**：Agent Server 加 healthcheck（`GET /alive`）+ `restart: always`。
   - **阶段失败重试**：agent 执行失败/超时 → `StageResult.status=FAILED`（retryable）→ 编排层（Temporal activity）重试 → 仍失败人工介入。
   - **沙箱资源配额 + 卡死检测**：max_iterations 上限 + stuck_detection + 资源配额，防 agent 死循环/OOM。
   - **模型能力兜底**：默认 `deepseek-v4-pro#oai`（tool calling 正常）；flash 会幻觉不调工具，不用于 agent 执行。
   - **LLM 网关不可用**（出网失败/限流/欠费）：阶段 FAILED + 重试 + 人工介入——这是**所有 LLM 方案共有风险**，无"平行 backup"可躲；不做功能残缺的降级副本。
3. **@dlc/api 无监听入口（已解决）**：`src/server.ts` 已补 `listen`（`PORT`/`HOST`/`DLC_SIDECAR_BASE`/`DATABASE_URL` env），容器 CMD = `node dist/server.js`；CORS 为集成阶段 TODO（同源反代可绕过，§3.6）。
3. **宿主端口冲突**：api 容器内 3000 与 langfuse-web 宿主 3000 冲突 → api 默认不映射宿主端口（内网 api:3000），宿主调试用 127.0.0.1:3010（§3）。
4. **Temporal 版本锁定**（§3 用 1.27.0 示例，定版后固定）；Temporal 高级可见性落库行为以 auto-setup 实际为准（§4.2）。
5. **可选附加容器**（temporal-ui、litellm 网关）是否纳入测试环境待定（§2）。
6. 生产云化差异（RDS MySQL/Postgres、ClickHouse Cloud、ElastiCache、云 S3）以 `部署架构决策-云化与高可用-v1.md` 为准，本文档为其中测试环境简化形态。

---

## 附录 A. 参考文档

| 文档 | 用途 |
|------|------|
| `部署架构决策-云化与高可用-v1.md` | 生产云化决策（本文档的简化来源） |
| `系统架构设计报告-ai-dlc-l2-v1.md` §6.4/§9 | 部署视图 / 云化拓扑 |
| `poc-temporal/docker-compose.yml` | Temporal + PG 已跑通配置（PG16 + DB=postgres12） |
| `poc-langfuse/docker-compose.yml` | Langfuse v4 六容器已跑通配置（DATABASE_URL/CLICKHOUSE_URL/REDIS/S3 env） |
| `poc-sidecar/README.md` | 边车 HTTP 契约（/v1/health、/v1/stages/run、confirm；PoC 端口 8790，实际产物端口 8000） |
| `接缝设计-编排层与引擎契约-v0.3.md` | 编排层↔引擎接缝契约 |
