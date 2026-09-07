"""OpenHandsExecutor 单元测试（注入 mock httpx 客户端：不起真实 Agent Server/LLM）。"""

from __future__ import annotations

import hashlib
import json

import httpx
import pytest

from app._contracts import StageConfig, StageContext, Status1, Type
from app.executor import get_executor
from app.openhands_executor import OpenHandsExecutor

TRACE_ID = "0123456789abcdef0123456789abcdef"
CONVERSATION_ID = "00000000-0000-0000-0000-000000000000"


class _FakeResponse:
    def __init__(self, status_code: int, json_data: dict | None = None, text: str = ""):
        self.status_code = status_code
        self._json_data = json_data if json_data is not None else {}
        self.text = text or json.dumps(self._json_data)

    def json(self):
        return self._json_data


class _FakeClient:
    """按 (method, url 前缀) 路由到预设响应；记录调用。

    ``set`` 传 list/tuple = 响应序列（重试场景：按序返回，耗尽后保持最后一个）。
    """

    def __init__(self):
        self.handlers: dict[tuple[str, str], _FakeResponse] = {}
        self.sequences: dict[tuple[str, str], list[_FakeResponse]] = {}
        self.calls: list[dict] = []

    def set(self, method: str, url_contains: str, resp):
        if isinstance(resp, (list, tuple)):
            self.sequences[(method, url_contains)] = list(resp)
        else:
            self.handlers[(method, url_contains)] = resp

    def _match(self, method, url):
        # 最长匹配优先（endswith），避免 "/api/conversations" 前缀误匹配 "/api/conversations/{id}/run"
        best = None
        for key in list(self.handlers) + list(self.sequences):
            m, u = key
            if m == method and url.endswith(u):
                if best is None or len(u) > len(best[1]):
                    best = (key, len(u))
        return best[0] if best else None

    def request(self, method, url, **kwargs):
        self.calls.append({"method": method, "url": url})
        key = self._match(method, url)
        if key is None:
            return _FakeResponse(500, {"detail": f"no handler for {method} {url}"})
        if key in self.sequences:
            seq = self.sequences[key]
            return seq.pop(0) if len(seq) > 1 else seq[0]
        return self.handlers[key]

    def post(self, url, json=None, headers=None):
        return self.request("POST", url, json=json, headers=headers)

    def get(self, url, headers=None):
        return self.request("GET", url, headers=headers)


def _context(stage: str = "develop") -> StageContext:
    return StageContext(
        projectId="proj-x", stageId=stage, stageInputs=[], goalRef="GR-1", traceId=TRACE_ID
    )


def _config() -> StageConfig:
    return StageConfig(templateRef={"id": "tpl", "version": "v1.0.0"}, gates=[])


def _executor(client: _FakeClient, tmp_path, **kw) -> OpenHandsExecutor:
    # 测试默认：重试 2 次 + 零退避延迟（不拖慢测试）；用例可覆盖（如退避调度测试）。
    kw.setdefault("llm_retries", 2)
    kw.setdefault("retry_base_delay_s", 0.0)
    kw.setdefault("traces_dir", tmp_path / "agent-traces")
    return OpenHandsExecutor(
        agent_server_base="http://oh:8080",
        session_api_key="test-key",
        llm_api_key="test-llm-key",
        workspace_base=tmp_path,
        client=client,
        **kw,
    )


def test_get_executor_openhands_returns_real_impl():
    exe = get_executor("openhands")
    assert isinstance(exe, OpenHandsExecutor)


def test_execute_success_collects_artifact(tmp_path):
    client = _FakeClient()
    client.set("POST", "/api/conversations", _FakeResponse(201, {"conversation_id": CONVERSATION_ID}))
    client.set("POST", "/api/conversations/%s/run" % CONVERSATION_ID, _FakeResponse(200, {}))
    client.set("GET", "/api/conversations/%s" % CONVERSATION_ID, _FakeResponse(200, {"execution_status": "finished"}))

    exe = _executor(client, tmp_path)
    # 预置产物文件（模拟 agent 写的）
    ws = tmp_path / CONVERSATION_ID
    ws.mkdir(parents=True, exist_ok=True)
    content = b"print('hello')\n"
    (ws / "main.py").write_bytes(content)

    result = exe.execute(_context("develop"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert len(result.artifacts) == 1
    art = result.artifacts[0]
    assert art.type == Type.CODE  # dev → code
    assert art.checksum == hashlib.sha256(content).hexdigest()
    assert art.producedBy == "sidecar:openhands-executor"


def test_execute_skips_dotgit(tmp_path):
    client = _FakeClient()
    client.set("POST", "/api/conversations", _FakeResponse(201, {"conversation_id": CONVERSATION_ID}))
    client.set("POST", "/api/conversations/%s/run" % CONVERSATION_ID, _FakeResponse(200, {}))
    client.set("GET", "/api/conversations/%s" % CONVERSATION_ID, _FakeResponse(200, {"execution_status": "finished"}))

    exe = _executor(client, tmp_path)
    ws = tmp_path / CONVERSATION_ID
    (ws / ".git").mkdir(parents=True, exist_ok=True)
    (ws / ".git" / "config").write_text("git config", encoding="utf-8")
    (ws / "doc.md").write_text("# doc", encoding="utf-8")

    result = exe.execute(_context("requirement"), _config(), CONVERSATION_ID)
    # 只收 doc.md，忽略 .git/config
    assert len(result.artifacts) == 1
    assert result.artifacts[0].type == Type.DOC  # req → doc


def test_execute_llm_api_key_missing_returns_failed(tmp_path):
    client = _FakeClient()
    exe = OpenHandsExecutor(
        agent_server_base="http://oh:8080",
        llm_api_key=None,
        workspace_base=tmp_path,
        traces_dir=tmp_path / "agent-traces",
        client=client,
    )
    result = exe.execute(_context(), _config(), CONVERSATION_ID)
    assert result.status == Status1.FAILED
    assert result.failure.code == "OPENHANDS_FAILED"


def test_execute_agent_error_returns_failed(tmp_path):
    client = _FakeClient()
    client.set("POST", "/api/conversations", _FakeResponse(201, {"conversation_id": CONVERSATION_ID}))
    client.set("POST", "/api/conversations/%s/run" % CONVERSATION_ID, _FakeResponse(200, {}))
    client.set("GET", "/api/conversations/%s" % CONVERSATION_ID, _FakeResponse(200, {"execution_status": "error"}))

    exe = _executor(client, tmp_path)
    result = exe.execute(_context(), _config(), CONVERSATION_ID)
    assert result.status == Status1.FAILED
    assert result.failure.code == "OPENHANDS_FAILED"
    # 终态 error = agent 异常终止：reason 按终态语义描述（不折叠成笼统「未完成」）
    assert "异常终止" in (result.failure.reason or "")
    assert "execution_status=error" in (result.failure.reason or "")


def test_execute_agent_timeout_status_described_not_undone(tmp_path, monkeypatch):
    """终态 timeout（runner 类执行体返回，非抛异常）→ reason 描述超时而非笼统「未完成」。"""
    monkeypatch.setattr(
        OpenHandsExecutor, "_run_agent", lambda self, cid, prompt, ws: "timeout"
    )
    exe = _executor(_FakeClient(), tmp_path)
    result = exe.execute(_context(), _config(), CONVERSATION_ID)
    assert result.status == Status1.FAILED
    assert result.failure.code == "OPENHANDS_FAILED"
    assert "等待超时" in (result.failure.reason or "")
    assert "未完成" not in (result.failure.reason or "")


def test_execute_run_agent_exception_passes_concrete_reason(tmp_path, monkeypatch):
    """_run_agent 抛连接错误（httpx.ConnectError）→ reason 透出具体 message，不吞掉。"""
    def _raise_connect(self, conversation_id, prompt, workspace_dir):
        raise httpx.ConnectError("All connection attempts failed")

    monkeypatch.setattr(OpenHandsExecutor, "_run_agent", _raise_connect)
    exe = _executor(_FakeClient(), tmp_path)
    result = exe.execute(_context(), _config(), CONVERSATION_ID)
    assert result.status == Status1.FAILED
    assert result.failure.code == "OPENHANDS_FAILED"
    assert "All connection attempts failed" in (result.failure.reason or "")
    assert result.failure.retryable is True


def test_wait_timeout_openhands_error_carries_message(tmp_path, monkeypatch):
    """openhands _wait 等待超时抛 OpenHandsError（带具体信息）→ 折叠 FAILED 不透传丢失。"""
    client = _FakeClient()
    client.set("POST", "/api/conversations", _FakeResponse(201, {"conversation_id": CONVERSATION_ID}))
    client.set("POST", "/api/conversations/%s/run" % CONVERSATION_ID, _FakeResponse(200, {}))
    monkeypatch.setattr("app.openhands_executor._MAX_WAIT_S", 0.0)  # deadline 即到 → 直接抛

    exe = _executor(client, tmp_path)
    result = exe.execute(_context(), _config(), CONVERSATION_ID)
    assert result.status == Status1.FAILED
    assert result.failure.code == "OPENHANDS_FAILED"
    assert "等待 agent 完成超时" in (result.failure.reason or "")


def test_wait_poll_http_error_body_in_reason(tmp_path):
    """轮询阶段 HTTP 状态错误（重试耗尽）→ reason 带状态码与服务端响应体摘要。"""
    client = _FakeClient()
    client.set("POST", "/api/conversations", _FakeResponse(201, {"conversation_id": CONVERSATION_ID}))
    client.set("POST", "/api/conversations/%s/run" % CONVERSATION_ID, _FakeResponse(200, {}))
    # 轮询恒 500（退避重试耗尽仍 500 → OpenHandsError）
    client.set("GET", "/api/conversations/%s" % CONVERSATION_ID, _FakeResponse(500, {"detail": "server exploded"}))

    exe = _executor(client, tmp_path, llm_retries=2, retry_base_delay_s=0.0)
    result = exe.execute(_context(), _config(), CONVERSATION_ID)
    assert result.status == Status1.FAILED
    assert result.failure.code == "OPENHANDS_FAILED"
    reason = result.failure.reason or ""
    assert "HTTP 500" in reason
    assert "server exploded" in reason  # 服务端给的具体信息不被吞掉


def test_execute_create_failed_returns_failed(tmp_path):
    client = _FakeClient()
    client.set("POST", "/api/conversations", _FakeResponse(500, {"detail": "boom"}))

    exe = _executor(client, tmp_path)
    result = exe.execute(_context(), _config(), CONVERSATION_ID)
    assert result.status == Status1.FAILED
    assert "boom" in (result.failure.reason or "")


# --------------------------------------------------------------------------
# Phase 4 LLM 调用退避重试（429/5xx 指数退避重试 2 次，替代直接 FAILED）
# --------------------------------------------------------------------------


def test_create_http_500_retried_with_backoff_then_failed(tmp_path):
    """Agent Server 5xx → 退避重试 2 次（共 3 次尝试）仍失败 → 契约 FAILED，retries 计入 metrics。"""
    client = _FakeClient()
    client.set("POST", "/api/conversations", _FakeResponse(500, {"detail": "boom"}))

    exe = _executor(client, tmp_path, llm_retries=2, retry_base_delay_s=0.0)
    result = exe.execute(_context(), _config(), CONVERSATION_ID)
    assert result.status == Status1.FAILED
    creates = [c for c in client.calls if c["method"] == "POST" and c["url"].endswith("/api/conversations")]
    assert len(creates) == 3  # 初始 + 2 次重试
    assert result.metrics.retries == 2


def test_create_429_then_success_retries(tmp_path):
    """429（上游限流）→ 退避重试 → 成功（限流不误伤）。"""
    client = _FakeClient()
    client.set(
        "POST",
        "/api/conversations",
        [
            _FakeResponse(429, {"detail": "rate limited"}),
            _FakeResponse(201, {"conversation_id": CONVERSATION_ID}),
        ],
    )
    client.set("POST", "/api/conversations/%s/run" % CONVERSATION_ID, _FakeResponse(200, {}))
    client.set("GET", "/api/conversations/%s" % CONVERSATION_ID, _FakeResponse(200, {"execution_status": "finished"}))

    exe = _executor(client, tmp_path, llm_retries=2, retry_base_delay_s=0.0)
    ws = tmp_path / CONVERSATION_ID
    ws.mkdir(parents=True, exist_ok=True)
    (ws / "main.py").write_bytes(b"print('hi')\n")

    result = exe.execute(_context("develop"), _config(), CONVERSATION_ID)
    assert result.status == Status1.SUCCESS
    creates = [c for c in client.calls if c["method"] == "POST" and c["url"].endswith("/api/conversations")]
    assert len(creates) == 2  # 429 → 重试 → 201
    assert result.metrics.retries == 1


def test_create_http_400_not_retried(tmp_path):
    """非 429 的 4xx（如 400/401/404）不重试——业务错误重试无意义。"""
    client = _FakeClient()
    client.set("POST", "/api/conversations", _FakeResponse(400, {"detail": "bad request"}))

    exe = _executor(client, tmp_path, llm_retries=2, retry_base_delay_s=0.0)
    result = exe.execute(_context(), _config(), CONVERSATION_ID)
    assert result.status == Status1.FAILED
    creates = [c for c in client.calls if c["method"] == "POST" and c["url"].endswith("/api/conversations")]
    assert len(creates) == 1
    assert result.metrics.retries == 0


def test_backoff_delay_schedule_exponential(monkeypatch, tmp_path):
    """退避延迟 = base × 2^attempt（attempt 0/1 → [0.5, 1.0]），指数增长。"""
    sleeps: list[float] = []
    monkeypatch.setattr("app.openhands_executor.time.sleep", lambda s: sleeps.append(s))
    client = _FakeClient()
    client.set("POST", "/api/conversations", _FakeResponse(500, {"detail": "boom"}))

    exe = _executor(client, tmp_path, llm_retries=2, retry_base_delay_s=0.5)
    result = exe.execute(_context(), _config(), CONVERSATION_ID)
    assert result.status == Status1.FAILED
    assert sleeps == [0.5, 1.0]  # 指数退避：base, base×2


def test_wait_poll_http_500_retried(tmp_path):
    """轮询阶段 5xx 同样退避重试（不因单次轮询抖动误判 FAILED）。"""
    client = _FakeClient()
    client.set("POST", "/api/conversations", _FakeResponse(201, {"conversation_id": CONVERSATION_ID}))
    client.set("POST", "/api/conversations/%s/run" % CONVERSATION_ID, _FakeResponse(200, {}))
    client.set(
        "GET",
        "/api/conversations/%s" % CONVERSATION_ID,
        [_FakeResponse(500, {"detail": "boom"}), _FakeResponse(200, {"execution_status": "finished"})],
    )

    exe = _executor(client, tmp_path, llm_retries=2, retry_base_delay_s=0.0)
    result = exe.execute(_context(), _config(), CONVERSATION_ID)
    assert result.status == Status1.SUCCESS
    polls = [c for c in client.calls if c["method"] == "GET" and c["url"].endswith(CONVERSATION_ID)]
    assert len(polls) == 2  # 500 → 重试 → 200
    assert result.metrics.retries == 1


# --------------------------------------------------------------------------
# 弱观测/日志（agent 执行轨迹回收，不依赖 Langfuse）
# --------------------------------------------------------------------------


def test_execute_writes_agent_trace_jsonl(tmp_path):
    """执行轨迹（run_start + 轮询快照 + 终态）append-only 落本地 JSONL。"""
    client = _FakeClient()
    client.set("POST", "/api/conversations", _FakeResponse(201, {"conversation_id": CONVERSATION_ID}))
    client.set("POST", "/api/conversations/%s/run" % CONVERSATION_ID, _FakeResponse(200, {}))
    client.set("GET", "/api/conversations/%s" % CONVERSATION_ID, _FakeResponse(200, {"execution_status": "finished"}))

    exe = _executor(client, tmp_path)
    ws = tmp_path / CONVERSATION_ID
    ws.mkdir(parents=True, exist_ok=True)
    (ws / "main.py").write_bytes(b"print('hi')\n")

    result = exe.execute(_context("develop"), _config(), CONVERSATION_ID)
    assert result.status == Status1.SUCCESS

    trace_file = tmp_path / "agent-traces" / f"{CONVERSATION_ID}.jsonl"
    assert trace_file.exists()
    lines = [
        json.loads(ln)
        for ln in trace_file.read_text(encoding="utf-8").splitlines()
        if ln.strip()
    ]
    types = [e["type"] for e in lines]
    assert types[0] == "run_start"
    assert "conversation_poll" in types
    assert "conversation_terminal" in types

    start = lines[0]
    assert start["project_id"] == "proj-x"
    assert start["stage_id"] == "develop"
    assert start["conversation_id"] == CONVERSATION_ID
    assert start["executor"] == "openhands"
    assert start["llm_model"]  # 模型名记录（LLM 级归因）

    term = next(e for e in lines if e["type"] == "conversation_terminal")
    assert term["execution_status"] == "finished"
    assert term["elapsed_s"] >= 0


def test_trace_write_failure_is_bypass(tmp_path):
    """旁路原则：trace 目录写失败（被普通文件占位）不阻断主流程，执行仍 SUCCESS。"""
    client = _FakeClient()
    client.set("POST", "/api/conversations", _FakeResponse(201, {"conversation_id": CONVERSATION_ID}))
    client.set("POST", "/api/conversations/%s/run" % CONVERSATION_ID, _FakeResponse(200, {}))
    client.set("GET", "/api/conversations/%s" % CONVERSATION_ID, _FakeResponse(200, {"execution_status": "finished"}))

    # traces_dir 指向一个已存在的普通文件：mkdir(parents=True, exist_ok=True) 抛
    # FileExistsError（OSError）→ append_trace 捕获并旁路，不抛、不阻断。
    blocker = tmp_path / "blocker"
    blocker.write_text("x", encoding="utf-8")

    exe = _executor(client, tmp_path, traces_dir=blocker)
    ws = tmp_path / CONVERSATION_ID
    ws.mkdir(parents=True, exist_ok=True)
    (ws / "main.py").write_bytes(b"print('hi')\n")

    result = exe.execute(_context("develop"), _config(), CONVERSATION_ID)
    assert result.status == Status1.SUCCESS  # 写失败不阻断执行
