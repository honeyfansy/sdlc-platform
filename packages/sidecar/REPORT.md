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
- `OpenHandsExecutor` —— **主执行体**（`app/openhands_executor.py`）：经 Agent Server REST API 驱动
  OpenHands agent（沙箱 + FileEditorTool/TerminalTool 多步工具 + 事件流 + hooks 门禁），
  真实读写文件。`DLC_EXECUTOR=openhands` 启用（详见第 7 节）。
- `LlmExecutor` —— **fallback 执行体**（`app/llm_executor.py`）：轻量文本生成（不起沙箱，快且省），
  调 LLM 生成阶段产物并落盘。`DLC_EXECUTOR=llm` 启用（详见第 6 节）。
- `get_executor()` 工厂：`DLC_EXECUTOR=mock|llm|openhands`（默认 mock，每次调用读环境变量；
  `get_executor(name)` 可显式覆盖）。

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

## 3. 测试（`python -m pytest -q`，49 passed）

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

`tests/test_llm_executor.py`（29 个，注入 mock httpx 客户端，不起真实 LLM、不读真实 token）覆盖：
1. 提示词构造：各 stageId 阶段任务 / 上游产物列表（stage@version）/ goalRef / 项目 / 无上游与无 goal 兜底。
2. LLM 成功 → 产物落盘 + ArtifactRef 字段（artifactId=llm-{stage}-{sha256[:12]}、uri、checksum=sha256(content)、
   type 映射 dev/test/cicd→code 其余→doc、tokens、metaHeader.based_on）。
3. 错误折叠 → FAILED（LLM_CALL_FAILED/retryable）：非 2xx（502）、网络错误（ConnectError）、超时
   （TimeoutException）、响应不可解析、空 content（不落盘）、api_key 缺失（不发请求）。
4. 工厂选择 `get_executor("llm")` / `DLC_EXECUTOR=llm`；env 配置兜底（DLC_LLM_* / DLC_ARTIFACT_DIR）与缺省值。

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
│   ├── executor.py        # StageExecutor + MockExecutor + LlmExecutor 工厂分支 + OpenHandsExecutor 桩
│   ├── llm_executor.py    # LlmExecutor：真实 AI 执行体（LLM 生成产物 + 落盘 + 错误折叠）
│   └── main.py            # FastAPI 3 路由 + 请求/响应模型
├── tests/
│   ├── test_api.py        # 20 个 HTTP 契约测试
│   └── test_llm_executor.py  # 29 个 LlmExecutor 单元测试（mock client）
├── pytest.ini             # pythonpath=. testpaths=tests
├── requirements.txt       # fastapi/uvicorn/pydantic/httpx/pytest 精确锁定
├── .gitignore
└── REPORT.md
```

## 6. LlmExecutor —— 真实 AI 执行体（LLM 生成阶段产物）

`app/llm_executor.py`：替换 MockExecutor 的确定性假产物，用真实 LLM 生成阶段产物并落盘。

### 设计

- 构造 `(base_url=None, api_key=None, model=None, artifact_dir=None, timeout=60.0, client=None)`，
  env 兜底：`DLC_LLM_BASE_URL`（默认 http://127.0.0.1:8787）/ `DLC_LLM_API_KEY`（真实部署必填）/
  `DLC_LLM_MODEL`（默认 deepseek-v4-flash#oai）/ `DLC_ARTIFACT_DIR`（默认 artifacts）。
- **同步** `httpx.Client` POST `{base_url}/v1/chat/completions`（OpenAI 兼容；路由同步 def 放线程池，阻塞安全）。
  每请求自建 client 用毕即关（不持有跨请求连接状态，AT-4）；`client` 参数为测试注入点
  （mock 客户端，不起真实 LLM、不读真实 token）。
- `get_executor()` 新增 `DLC_EXECUTOR=llm` 分支（对 `llm_executor` 延迟 import 避免循环引用），
  并支持 `get_executor("llm")` 显式覆盖（测试接缝）。StageExecutor 接口签名零改动。

### 提示词模板（MVP 简单模板，`_build_prompt`）

按 stageId 映射一句中文阶段任务（prepare→准备/charter、req→需求文档+验收标准、arch→架构设计/ADR、
test-prep→测试策略、test-case→测试用例、dev→代码、test→测试结果、cicd→CI/CD、doc→文档），
附 projectId / goalRef / 上游产物列表（`stage@version`，如 `req@v1、arch@v1`）：

```
【阶段任务】{阶段任务}
【项目】{projectId}
【目标引用（goalRef）】{goalRef}
【上游产物】{stage@version 列表}
【输出要求】只输出 Markdown 产物正文；不要 ``` 围栏包裹整篇；不要输出思考/推理过程；
            简明扼要，正文控制在 300 字以内。
```

> 实测约束：网关对 completion 有 2048 token 硬顶（max_tokens 再大也被截断），推理型模型易把预算
> 全部耗尽在思维链上导致 content 为空。"正文控制在 300 字以内"让模型在预算内完成推理并产出正文
> （见真实联调）。

### 产物落盘

- `content` → `{artifact_dir}/{projectId}/{stageId}/{artifactId}.md`（utf-8，幂等 mkdir，无锁 AT-4）。
- ArtifactRef：`artifactId=llm-{stageId}-{sha256[:12]}`；`type` 映射 dev/test/cicd→code 其余→doc；
  `uri=artifacts/{projectId}/{stageId}/{artifactId}.md`（相对路径）；`checksum=sha256(content)`；
  `producedBy=sidecar:llm-executor`；metaHeader（type/stage/generated_at=now UTC/contractVersion=0.1.0/
  based_on={projectId, goalRef, conversationId}）。
- `metrics`：tokens=usage.total_tokens、durationMs=真实耗时、retries=0。

### 错误语义（不抛异常穿透路由，AT-6：业务状态一律由路由映射 200）

一律 `StageResult(status=FAILED, artifacts=[], failure=Failure(code='LLM_CALL_FAILED', reason=<摘要>, retryable=True))`：

| 场景 | reason 摘要 |
|---|---|
| LLM 非 2xx | `LLM 网关返回 HTTP {code}: {截断响应体}`（不带 Authorization 头） |
| 网络错误 | `LLM 网络错误：{异常类名}` |
| 超时 | `LLM 调用超时（timeout=60.0s）` |
| 响应不可解析 | `LLM 调用失败：{异常类名}: ...`（防御折叠） |
| 空 content | `LLM 返回空产物（推理可能超出 max_tokens 预算）`（不落盘） |
| api_key 未配置 | `DLC_LLM_API_KEY 未配置，无法调用 LLM...`（不发请求） |

### 真实联调结果（smoke，2025-08-29）

`DLC_EXECUTOR=llm DLC_LLM_API_KEY=<settings.json env.ANTHROPIC_AUTH_TOKEN，本报告省略为 <REDACTED>>`
启动 uvicorn，`POST /v1/stages/run`（dev 阶段，上游 req@v1、arch@v1）：

- 响应 `status=SUCCESS`，`metrics={tokens: 875, durationMs: 6754, retries: 0}`；
- 产物 `llm-dev-abe40b9d0923`（type=code, uri=artifacts/smoke-proj/dev/...）落盘，
  `sha256(content) == checksum` 成立；
- 正文为真实 Java 实现（SmokeController/SmokeService 分层 + 健康检查），质量达 MVP 预期。

联调中发现并修复：初始 max_tokens=2048 下模型把预算耗尽在推理（reasoning_tokens=2048，content 空串，
checksum 为 sha256("")）；提示词加入"简明扼要 300 字内"约束后产出正文；并新增**空 content → FAILED 守卫**
（不落盘空产物）。

### 遗留 TODO

1. **内容注入/质量优化**：当前仅把 LLM 正文当产物，不做契约字段注入、不校验产物质量；MVP 按任务约定不追求质量。
2. **提示词版本化（F-1003）**：`_STAGE_TASKS`/模板硬编码在代码里，应引入提示词版本化（对齐 templateRef/promptRef）。
3. ~~OpenHands 完整接入~~：**已完成（2026-08-30）**——经 Agent Server REST 驱动（方案 B），见第 7 节。
4. **max_tokens 自适应**：网关 2048 completion 硬顶下长任务仍可能空产物（已折叠 FAILED）；后续可按模型
   路由/任务类型自适应提示词长度或请求参数；若网关放开上限可移除"300 字内"约束换取更完整产物。
5. **token 治理**：`DLC_LLM_API_KEY` 为明文 env；生产建议接密钥管理（编排层注入），本包只从 env/构造参数读取。

## 7. Issues / 遗留

- **无阻塞 issue**。以下为集成阶段注意事项：
  1. `OpenHandsExecutor` 已接 Agent Server REST（2026-08-30，方案 B）：真实沙箱 + 多步工具调用；
     默认模型 `deepseek-v4-pro#oai`（flash 会幻觉不调工具）；会话续跑锚点 = conversation_id。
  2. `/v1/stages/{id}/confirm` 为 MVP 桩：ConfirmationPolicy 的二次确认规则、幂等记录（AT-5 requestId）
     由编排层/集成阶段补全；当前仅 ack。
  3. `DLC_MOCK_RESULT_STATUS` / `DLC_EXECUTOR` 为测试接缝环境变量，生产部署默认 mock 执行器；
     集成阶段切 OpenHands 后建议移除或收窄。
  4. 依赖版本按本地 `.venv` 锁定（pydantic 2.13.5 等）；若 contracts 生成链更新 generated.py，
     本包无需改动（只读引用），仅需 `pip install -r requirements.txt` 对齐 pydantic 版本。
  5. 合同命名建议：`conversationId` 若需与 TS `ToolExecutor` 客户端（contracts-internal seams）严格对齐，
     可在集成阶段确认客户端侧解析字段（当前为 StageResult 超集，多余字段被 TS 忽略，兼容）。
