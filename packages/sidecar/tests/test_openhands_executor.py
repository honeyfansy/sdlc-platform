"""OpenHandsExecutor 单元测试（注入 mock httpx 客户端：不起真实 Agent Server/LLM）。"""

from __future__ import annotations

import hashlib
import json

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
    """按 (method, url 前缀) 路由到预设响应；记录调用。"""

    def __init__(self):
        self.handlers: dict[tuple[str, str], _FakeResponse] = {}
        self.calls: list[dict] = []

    def set(self, method: str, url_contains: str, resp: _FakeResponse):
        self.handlers[(method, url_contains)] = resp

    def _find(self, method, url):
        # 最长匹配优先（endswith），避免 "/api/conversations" 前缀误匹配 "/api/conversations/{id}/run"
        best = None
        for (m, u), resp in self.handlers.items():
            if m == method and url.endswith(u):
                if best is None or len(u) > len(best[0]):
                    best = (u, resp)
        return best[1] if best else _FakeResponse(500, {"detail": f"no handler for {method} {url}"})

    def post(self, url, json=None, headers=None):
        self.calls.append({"method": "POST", "url": url})
        return self._find("POST", url)

    def get(self, url, headers=None):
        self.calls.append({"method": "GET", "url": url})
        return self._find("GET", url)


def _context(stage: str = "dev") -> StageContext:
    return StageContext(
        projectId="proj-x", stageId=stage, stageInputs=[], goalRef="GR-1", traceId=TRACE_ID
    )


def _config() -> StageConfig:
    return StageConfig(templateRef={"id": "tpl", "version": "v1.0.0"}, gates=[])


def _executor(client: _FakeClient, tmp_path, **kw) -> OpenHandsExecutor:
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

    result = exe.execute(_context("dev"), _config(), CONVERSATION_ID)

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

    result = exe.execute(_context("req"), _config(), CONVERSATION_ID)
    # 只收 doc.md，忽略 .git/config
    assert len(result.artifacts) == 1
    assert result.artifacts[0].type == Type.DOC  # req → doc


def test_execute_llm_api_key_missing_returns_failed(tmp_path):
    client = _FakeClient()
    exe = OpenHandsExecutor(agent_server_base="http://oh:8080", llm_api_key=None, workspace_base=tmp_path, client=client)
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


def test_execute_create_failed_returns_failed(tmp_path):
    client = _FakeClient()
    client.set("POST", "/api/conversations", _FakeResponse(500, {"detail": "boom"}))

    exe = _executor(client, tmp_path)
    result = exe.execute(_context(), _config(), CONVERSATION_ID)
    assert result.status == Status1.FAILED
    assert "boom" in (result.failure.reason or "")
