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
- `MockExecutor` —— **确定性产出**：sha256(规范序列化输入) 推导 artifacts/metrics/generated_at，
  同请求两次响应体完全一致；默认 SUCCESS。测试接缝 `DLC_MOCK_RESULT_STATUS`
  （SUCCESS/FAILED/GATE_BLOCKED/NEEDS_REVIEW）供集成验证四值业务状态。
- `OpenHandsExecutor` —— 真实 OpenHands SDK v1.43.1 **接口桩**：本阶段不 import openhands，
  调用抛 `NotImplementedError`，接入留到集成阶段。
- `get_executor()` 工厂：`DLC_EXECUTOR=mock|openhands`（默认 mock，每次调用读环境变量）。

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

## 3. 测试（`python -m pytest -q`，20 passed）

`tests/test_api.py` 覆盖：
1. `/v1/stages/run` 合法请求 → 200 + `status=SUCCESS` + **同 projectId/stageId 两次调用 conversationId 相同**、
   完整响应体确定性一致、uuid5 形态、checksum=64 hex、metaHeader.based_on 带 conversationId。
2. conversation_id 与 uuid5 推导式一致；goalRef 不同 → id 不同；goalRef 缺省≡空串。
3. schema 校验失败 → 422：缺必填字段 / 类型错误 / 多余字段（extra=forbid）/ 非法枚举 / 非法 pattern。
4. AT-6：`FAILED/GATE_BLOCKED/NEEDS_REVIEW` 三态（+SUCCESS）→ 一律 HTTP 200；GATE_BLOCKED 携带 gateReport 且无 failure。
5. `/v1/health`：DLC_MODEL_TEMPLATE 设置 → 断言值；缺失 → ok=true 且 modelTemplate=null。
6. `/v1/stages/{id}/confirm`：带/不带请求体 → ack JSON（acknowledged/stageId/policy/timestamp）。
7. 执行器单测：工厂默认 Mock；DLC_EXECUTOR=openhands → OpenHandsExecutor 桩；桩调用抛 NotImplementedError；
   conversation_id 确定性单测。

真实 pytest 输出（节选）：

```
$ ./.venv/bin/python -m pytest -q
....................                                                     [100%]
=============================== warnings summary ===============================
... StarletteDeprecationWarning: Using `httpx` with `starlette.testclient` is deprecated ...
```

（唯一 warning 来自 starlette 对 httpx 的弃用提示，不影响功能。）

## 4. 冒烟验证（uvicorn）

`python -m uvicorn app.main:app --host 127.0.0.1 --port 8000` 可启动；curl 验证：

- `GET /v1/health` → `{"ok":true,"modelTemplate":"deepseek-v4-flash"|null,"version":"0.1.0"}` HTTP 200
- `POST /v1/stages/run`（合法体）→ `{"status":"SUCCESS",...,"conversationId":"44be4701-..."}` HTTP 200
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
│   ├── executor.py        # StageExecutor + MockExecutor + OpenHandsExecutor 桩 + get_executor
│   └── main.py            # FastAPI 3 路由 + 请求/响应模型
├── tests/test_api.py      # 20 个测试
├── pytest.ini             # pythonpath=. testpaths=tests
├── requirements.txt       # fastapi/uvicorn/pydantic/httpx/pytest 精确锁定
├── .gitignore
└── REPORT.md
```

## 6. Issues / 遗留

- **无阻塞 issue**。以下为集成阶段注意事项：
  1. `OpenHandsExecutor` 为桩：真实 SDK v1.43.1 接入需在集成阶段引入 `openhands` 依赖并实现会话续跑
     （conversation_id 已作为续跑锚点就绪）。
  2. `/v1/stages/{id}/confirm` 为 MVP 桩：ConfirmationPolicy 的二次确认规则、幂等记录（AT-5 requestId）
     由编排层/集成阶段补全；当前仅 ack。
  3. `DLC_MOCK_RESULT_STATUS` / `DLC_EXECUTOR` 为测试接缝环境变量，生产部署默认 mock 执行器；
     集成阶段切 OpenHands 后建议移除或收窄。
  4. 依赖版本按本地 `.venv` 锁定（pydantic 2.13.5 等）；若 contracts 生成链更新 generated.py，
     本包无需改动（只读引用），仅需 `pip install -r requirements.txt` 对齐 pydantic 版本。
  5. 合同命名建议：`conversationId` 若需与 TS `ToolExecutor` 客户端（contracts-internal seams）严格对齐，
     可在集成阶段确认客户端侧解析字段（当前为 StageResult 超集，多余字段被 TS 忽略，兼容）。
