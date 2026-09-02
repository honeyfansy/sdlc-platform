"""CliRunnerExecutor 单元测试（注入 mock httpx 客户端：不起真 runner、不构造 StageContext）。"""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest

from app.cli_runner_executor import CliRunnerExecutor
from app.executor import get_executor
from app.http_agent_executor import OpenHandsError


def test_factory_maps_claude_code():
    ex = get_executor("claude-code")
    assert isinstance(ex, CliRunnerExecutor)
    assert ex.runner_base == "http://claude-code-runner:8000"


def test_run_agent_polls_to_finished():
    captured: dict = {}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST" and request.url.path == "/v1/runs":
            captured["body"] = json.loads(request.content)
            captured["headers"] = request.headers
            return httpx.Response(201, json={"run_id": "rid", "status": "queued"})
        if request.method == "GET" and request.url.path == "/v1/runs/rid":
            return httpx.Response(200, json={"run_id": "rid", "status": "finished"})
        return httpx.Response(404, json={"detail": "not found"})

    client = httpx.Client(transport=httpx.MockTransport(handler))
    ex = CliRunnerExecutor(
        runner_base="http://runner",
        runner_api_key="test-key",
        llm_retries=0,
        retry_base_delay_s=0.0,
        client=client,
    )
    status = ex._run_agent("rid", "prompt", Path("/tmp/rid"))
    assert status == "finished"
    # C1：runner 容器内工作路径 = /workspace/{conversation_id}（host ./openhands-workspace 挂 /workspace）
    assert captured["body"]["working_dir"] == "/workspace/rid"
    assert captured["headers"].get("X-DLC-Conversation-Id") == "rid"


def test_run_agent_non_2xx_raises():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(500, json={"detail": "boom"})

    client = httpx.Client(transport=httpx.MockTransport(handler))
    ex = CliRunnerExecutor(
        runner_base="http://runner",
        runner_api_key="test-key",
        llm_retries=0,
        retry_base_delay_s=0.0,
        client=client,
    )
    with pytest.raises(OpenHandsError):
        ex._run_agent("rid", "prompt", Path("/tmp/rid"))


def test_run_agent_sends_env_timeout_s(monkeypatch):
    """DLC_RUN_TIMEOUT_S 应反映到 POST body 的 limits.timeout_s（缺省 1800）。"""
    captured: dict = {}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST" and request.url.path == "/v1/runs":
            captured["body"] = json.loads(request.content)
            run_id = captured["body"]["run_id"]
            return httpx.Response(201, json={"run_id": run_id, "status": "queued"})
        if request.method == "GET" and request.url.path.startswith("/v1/runs/"):
            run_id = request.url.path.rsplit("/", 1)[-1]
            return httpx.Response(200, json={"run_id": run_id, "status": "finished"})
        return httpx.Response(404, json={"detail": "not found"})

    client = httpx.Client(transport=httpx.MockTransport(handler))
    ex = CliRunnerExecutor(
        runner_base="http://runner",
        runner_api_key="test-key",
        llm_retries=0,
        retry_base_delay_s=0.0,
        client=client,
    )
    # 缺省：1800
    monkeypatch.delenv("DLC_RUN_TIMEOUT_S", raising=False)
    ex._run_agent("rid", "prompt", Path("/tmp/rid"))
    assert captured["body"]["limits"]["timeout_s"] == 1800
    # env 覆盖
    monkeypatch.setenv("DLC_RUN_TIMEOUT_S", "3600")
    ex._run_agent("rid2", "prompt", Path("/tmp/rid2"))
    assert captured["body"]["limits"]["timeout_s"] == 3600


def test_wait_non_json_raises_openhands_error():
    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST" and request.url.path == "/v1/runs":
            return httpx.Response(201, json={"run_id": "rid", "status": "queued"})
        if request.method == "GET" and request.url.path == "/v1/runs/rid":
            return httpx.Response(200, text="not-json")
        return httpx.Response(404, json={"detail": "not found"})

    client = httpx.Client(transport=httpx.MockTransport(handler))
    ex = CliRunnerExecutor(
        runner_base="http://runner",
        runner_api_key="test-key",
        llm_retries=0,
        retry_base_delay_s=0.0,
        client=client,
    )
    with pytest.raises(OpenHandsError):
        ex._run_agent("rid", "prompt", Path("/tmp/rid"))
