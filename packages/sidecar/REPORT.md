# sidecar REPORT — P6 M-TOOL-01 工具层边车（Python）

> 包路径：`packages/sidecar`（独立 Python 项目，非 pnpm workspace）
> 数据契约：`packages/contracts/src/generated/generated.py`（冻结，只读引用）
> 冻结基线：`d8e21af`（S0 契约冻结）

## 1. 实现范围（M-TOOL-01，I-20/21/22）

| 端点 | 契约 | 实现 |
|---|---|---|
| `POST /v1/stages/run` | I-20 执行阶段 | 请求 = `StageContext + StageConfig`（generated.py 模型），响应 = `StageResult` 超集 + `conversationId` |
| `POST /v1/stages/{id}/confirm` | I-21 动作级确认 | ConfirmationPolicy MVP 桩 → `{acknowledged, stageId, policy, timestamp}` |
| `GET /v1/health` | I-22 健康检查 | `{ok, modelTemplate, version}`；modelTemplate 读 `DLC_MODEL_TEMPLATE`，缺失 → `ok=true, modelTemplate=null` 并记录 warning（防模型连接漂移） |

### conversation_id（幂等/续跑锚点）

`conversation_id = uuid5(自定义固定 namespace, f"{projectId}/{stageId}/{goalRef or ''}")`
（`app/conversation.py`，namespace 基于 `uuid.NAMESPACE_URL` + 固定域名派生）。
同 (projectId, stageId, goalRef) 恒推导同一 uuid5；goalRef 缺省与空串等价。
conversationId 以 `StageRunResponse(StageResult)` 超集字段返回（编排层可按 StageResult 解析，多余字段忽略）。

### 执行器抽象（app/executor.py）

- `StageExecutor(ABC).execute(context, config, conversation_id) -> StageResult` —— 构造器注入点。
- `MockExecutor` —— **确定性产出**（无外部依赖），测试/CI 用：sha256(规范序列化输入) 推导
  artifacts/metrics/generated_at，同请求两次响应完全一致；默认 SUCCESS。
  测试接缝 `DLC_MOCK_RESULT_STATUS`（SUCCESS/FAILED/GATE_BLOCKED/NEEDS_REVIEW）供集成验证四值业务状态。
- `OpenHandsExecutor` —— **主执行体**（`app/openhands_executor.py`）：经 Agent Server REST 驱动
  OpenHands agent（沙箱 + 多步工具 + 事件流 + hooks 门禁 + 动作级确认），真实读写文件。
  `DLC_EXECUTOR=openhands` 启用（详见第 6 节）。
- `get_executor()` 工厂：`DLC_EXECUTOR=mock|openhands`（**默认 openhands —— 默认真 AI（OpenHands），
  mock 仅显式 `DLC_EXECUTOR=mock` 才启用（测试/CI）**；每次调用读环境变量；
  `get_executor(name)` 可显式覆盖；`openhands` 分支延迟 import 避免循环引用）。

## 2. 架构红线遵守

- **AT-4 边车禁自建锁**：全包无 threading/asyncio/multiprocessing/fcntl/filelock 等任何锁原语；
  executor 无跨请求共享状态，conversation_id 由路由层确定性推导注入。
- **AT-6 GATE_BLOCKED 走 200**：四值业务状态一律 HTTP 200；仅请求体 schema 校验失败（缺字段/类型错/
  多余字段/枚举与 pattern 不匹配）返回 422（FastAPI 自动映射 RequestValidationError）。
  Mock 的 GATE_BLOCKED/NEEDS_REVIEW 附带 `gateReport`（decision=block/flag）且 **failure=null**
  —— 门禁拦截与执行失败严格分离（QC-05）。
- **contracts 冻结只读**：通过 `app/_contracts.py` 的 `sys.path.insert(0, contracts/src/generated)` 直接引用
  `generated.py`，未复制、未修改 contracts 包任何文件；`StageRunResponse`/`HealthResponse` 等
  HTTP 侧包装模型为本包自有（conversationId 是任务明确允许的自定义字段）。
- **字段以 generated.py 为准**：未凭空造契约字段；请求/响应的业务字段全部来自生成的 pydantic 模型。

## 3. 测试（`python -m pytest -q`，25 passed）

`tests/test_api.py` 覆盖：
1. `/v1/stages/run` 合法请求 → 200 + `status=SUCCESS` + **同 projectId/stageId 两次调用 conversationId 相同**、
   完整响应体确定性一致、uuid5 形态、checksum=64 hex、metaHeader.based_on 带 conversationId。
2. conversation_id 与 uuid5 推导式一致；goalRef 不同 → id 不同；goalRef 缺省≡空串。
3. schema 校验失败 → 422：缺必填字段 / 类型错误 / 多余字段（extra=forbid）/ 非法枚举 / 非法 pattern。
4. AT-6：`FAILED/GATE_BLOCKED/NEEDS_REVIEW` 三态（+SUCCESS）→ 一律 HTTP 200；GATE_BLOCKED 携带 gateReport 且无 failure。
5. `/v1/health`：DLC_MODEL_TEMPLATE 设置 → 断言值；缺失 → ok=true 且 modelTemplate=null。
6. `/v1/stages/{id}/confirm`：带/不带请求体 → ack JSON（acknowledged/stageId/policy/timestamp）。
7. 执行器单测：工厂默认 OpenHands（真 AI 即默认执行体）；`DLC_EXECUTOR=mock` 显式启用
   Mock（契约测试统一走 mock 以保确定性）；conversation_id 确定性单测。

`tests/test_openhands_executor.py`（6 个，注入 mock httpx 客户端，不起真实 Agent Server/LLM）覆盖：
1. 工厂选择 `get_executor("openhands")` 返回真实实现。
2. 成功路径：创建 conversation + run + 轮询 finished → 收产物（ArtifactRef 字段：checksum/type 映射/producedBy）。
3. 产物过滤：跳过 `.git`、`__pycache__`、`.pyc`、隐藏文件。
4. 失败折叠 → FAILED：llm_api_key 缺失（不发请求）、agent error、创建 conversation 非 2xx。

## 4. 冒烟验证（uvicorn）

`python -m uvicorn app.main:app --host 127.0.0.1 --port 8000` 可启动；curl 验证：

- `GET /v1/health` → `{"ok":true,"modelTemplate":"..."|null,"version":"0.1.0"}` HTTP 200
- `POST /v1/stages/run`（合法体）→ `{"status":"SUCCESS",...,"conversationId":"..."}` HTTP 200
- `DLC_MOCK_RESULT_STATUS=GATE_BLOCKED` 启动 → 同请求 `{"status":"GATE_BLOCKED","gateReport":{...,"decision":"block"},...}` HTTP 200
- 缺 projectId → HTTP 422 `{"detail":[{"type":"missing","loc":["body","context","projectId"],...}]}`
- `POST /v1/stages/req/confirm` → `{"acknowledged":true,"stageId":"req","policy":"mvp-stub",...}` HTTP 200

## 5. 交付文件

```
packages/sidecar/
├── app/
│   ├── __init__.py        # 包说明 + __version__=0.1.0
│   ├── _contracts.py      # 冻结契约只读接入（sys.path 引用 generated.py）
│   ├── conversation.py    # uuid5 确定性 conversation_id
│   ├── executor.py        # StageExecutor + MockExecutor + OpenHandsExecutor 工厂分支
│   ├── openhands_executor.py  # OpenHandsExecutor：Agent Server REST 驱动（沙箱 + 多步工具 + 产物收集）
│   └── main.py            # FastAPI 3 路由 + 请求/响应模型
├── tests/
│   ├── test_api.py        # HTTP 契约 + 执行器工厂测试
│   └── test_openhands_executor.py  # OpenHandsExecutor 单元测试（mock client）
├── pytest.ini             # pythonpath=. testpaths=tests
├── requirements.txt       # fastapi/uvicorn/pydantic/httpx/pytest 精确锁定
├── .gitignore
└── REPORT.md
```

## 6. OpenHandsExecutor —— 主执行体（Agent Server REST 驱动）

`app/openhands_executor.py`：经 Agent Server REST API 驱动 OpenHands agent 真实完成阶段任务。
**完全基于 OpenHands 体系**，无平行"轻量文本生成"执行体——沙箱隔离、
多步工具调用、事件流、hooks 门禁、动作级确认是 Level 2 的骨架，不做功能残缺的降级副本。

### 架构（方案 B：Agent Server REST）

- Agent Server 独立容器（Docker `agent-canvas --backend-only`，自带 Python 3.12 + 沙箱）。
- 边车（本进程）用同步 `httpx.Client` 调其 REST API，**不 import openhands.sdk**（边车保持 Python 3.10）。
- LLM 走 LiteLLM 抽象：`openai/deepseek-v4-pro#oai` + `base_url` 指向 8787 网关 OpenAI 兼容端点。
- REST 流程：`POST /api/conversations`（workspace + agent{llm,tools} + initial_message + conversation_id）
  → `POST /api/conversations/{id}/run` → 轮询 `execution_status` → 收产物文件。

### 配置（构造参数优先，其次 env）

| env | 默认 | 说明 |
|---|---|---|
| `DLC_OPENHANDS_BASE` | http://localhost:8080 | Agent Server REST 地址 |
| `DLC_OPENHANDS_API_KEY` | dlc-dev-key | 会话密钥（`X-Session-API-Key` 头；Agent Server 侧 `OH_SESSION_API_KEYS_0`） |
| `DLC_OPENHANDS_WORKSPACE` | openhands-workspace | 宿主 workspace 根（挂载到 Agent Server 容器 /workspace） |
| `DLC_OPENHANDS_LLM_BASE_URL` | http://host.docker.internal:8787/v1 | 容器内访问宿主 LLM 网关 |
| `DLC_LLM_MODEL` | deepseek-v4-pro#oai | pro tool calling 正常；flash 会幻觉不调工具 |
| `DLC_LLM_API_KEY` | 必填 | LLM token（仅 env/构造参数读取，绝不落代码/日志） |

### 工具（Agent Server 注册名）

`file_editor` + `terminal`（**注册名小写**，不是类名 FileEditorTool/TerminalTool——后者报
"ToolDefinition is not registered"）。agent 在 workspace 里真实创建/编辑文件、跑 bash 验证。

### 产物收集

收 workspace 里 agent 产出的文件，过滤 `.git`/`__pycache__`/`.pyc`/隐藏文件，每个文件 →
ArtifactRef（artifactId=openhands-{stage}-{sha256[:12]}、checksum=sha256(content)、
type 映射 dev/test/cicd→code 其余→doc、producedBy=sidecar:openhands-executor）。

### 错误语义（不抛异常穿透路由）

一律 `StageResult(status=FAILED, artifacts=[], failure=Failure(code='OPENHANDS_FAILED', retryable=True))`：
Agent Server 非 2xx / agent 未完成（error/超时）/ llm_api_key 缺失。

### 真实联调结果（2026-08-30）

`DLC_EXECUTOR=openhands` 启动 uvicorn，`POST /v1/stages/run`（dev 阶段）：
- `status=SUCCESS`，metrics durationMs≈198s（agent 真实执行约 3.3 分钟）；
- 产物 = 完整 Python 项目（`app/main.py`/`models.py`/`store.py` + `tests/test_api.py` + `requirements.txt`/`README`），
  全部落盘且 sha256 校验成立。
- PoC 验证：flash 模型（`deepseek-v4-flash#oai`）会"声称完成但未调工具"（幻觉），pro 模型真实调
  file_editor 写文件——故默认 pro。

## 7. Issues / 遗留

1. `/v1/stages/{id}/confirm` 为 MVP 桩：ConfirmationPolicy 的二次确认规则、幂等记录（AT-5 requestId）
   由编排层/集成阶段补全；当前仅 ack（OpenHands 侧有 `/events/respond_to_confirmation` 端点可接）。
2. `DLC_MOCK_RESULT_STATUS` 为测试接缝环境变量；`DLC_EXECUTOR` 缺省即 `openhands`（默认真 AI），
   mock 仅显式 `DLC_EXECUTOR=mock` 启用（测试/CI）。
3. 依赖版本按本地 `.venv` 锁定（pydantic 2.13.5 等）；若 contracts 生成链更新 generated.py，
   本包无需改动（只读引用），仅需 `pip install -r requirements.txt` 对齐 pydantic 版本。
4. 合同命名建议：`conversationId` 若需与 TS `ToolExecutor` 客户端（contracts-internal seams）严格对齐，
   可在集成阶段确认客户端侧解析字段（当前为 StageResult 超集，多余字段被 TS 忽略，兼容）。
5. OpenHands 可靠性：Agent Server 锁定镜像版本（不用 latest）+ 阶段 FAILED 重试 + 人工介入 + 健康检查
   （详见部署文档 §OpenHands 可靠性）。
