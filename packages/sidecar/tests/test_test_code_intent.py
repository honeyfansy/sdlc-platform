"""ADR-002（行动 11/12，sidecar 侧安全部分）testCodeIntent 产出测试。

验证 ``HttpAgentExecutor.execute`` 的 SUCCESS 产出分支对 test-strategy 阶段附加
``testCodeIntent``（测试代码接入意图，两拍第一拍粗筛结果）：

- test-strategy 默认（无 env / 无 ctx 声明）→ ``none``（缺省语义，存量零破坏）；
- env ``DLC_TEST_CODE_INTENT=automation`` → ``automation``；
- 上游 ctx 已透传（``context.testCodeIntent``）→ 沿用，且 **ctx 优先于 env**（显式声明优先）；
- 非 test-strategy 阶段（develop）即使 env=automation 也不产出该字段（行为不变）。

与 test_git.py 同风格：真实 OpenHandsExecutor.execute（走 _run_agent）+ fake Agent Server
HTTP 客户端（不起真实 agent 服务）。
"""

from __future__ import annotations

import json
from pathlib import Path

# 别名导入（Test* 前缀会让 pytest 误把枚举当测试类收集，见 collection warning）。
from app._contracts import StageConfig, StageContext, Status1
from app._contracts import TestCodeIntent as _TestCodeIntent
from app.openhands_executor import OpenHandsExecutor

TRACE_ID = "0123456789abcdef0123456789abcdef"
CONVERSATION_ID = "00000000-0000-0000-0000-000000000000"


# ----------------------------------------------------------------------
# 测试工具：fake Agent Server 客户端（复用 test_git.py 同款形状的最小集）
# ----------------------------------------------------------------------


def _context(stage: str = "test-strategy", **kw) -> StageContext:
    return StageContext(
        projectId="proj-x", stageId=stage, stageInputs=[], goalRef="GR-1",
        traceId=TRACE_ID, **kw,
    )


def _config() -> StageConfig:
    return StageConfig(templateRef={"id": "tpl", "version": "v1.0.0"}, gates=[])


class _FakeResponse:
    def __init__(self, status_code: int, json_data: dict | None = None, text: str = ""):
        self.status_code = status_code
        self._json_data = json_data if json_data is not None else {}
        self.text = text or json.dumps(self._json_data)

    def json(self):
        return self._json_data


class _FakeClient:
    """按 (method, url 后缀) 路由；GET status 挂 on_status_get（模拟 agent 完成）。"""

    def __init__(self, on_status_get=None):
        self.handlers: dict[tuple[str, str], _FakeResponse] = {}
        self.on_status_get = on_status_get

    def set(self, method: str, url_contains: str, resp: _FakeResponse):
        self.handlers[(method, url_contains)] = resp

    def _find(self, method, url):
        best = None
        for (m, u), resp in self.handlers.items():
            if m == method and url.endswith(u):
                if best is None or len(u) > len(best[0]):
                    best = (u, resp)
        return best[1] if best else _FakeResponse(500, {"detail": f"no handler for {method} {url}"})

    def post(self, url, json=None, headers=None):
        return self._find("POST", url)

    def get(self, url, headers=None):
        if self.on_status_get is not None:
            self.on_status_get()
        return self._find("GET", url)

    def request(self, method, url, **kwargs):
        if method == "GET":
            return self.get(url, headers=kwargs.get("headers"))
        return self.post(url, json=kwargs.get("json"), headers=kwargs.get("headers"))


def _happy_client() -> _FakeClient:
    client = _FakeClient()
    client.set("POST", "/api/conversations", _FakeResponse(201, {"conversation_id": CONVERSATION_ID}))
    client.set("POST", f"/api/conversations/{CONVERSATION_ID}/run", _FakeResponse(200, {}))
    client.set("GET", f"/api/conversations/{CONVERSATION_ID}", _FakeResponse(200, {"execution_status": "finished"}))
    return client


def _executor(tmp_path: Path) -> OpenHandsExecutor:
    return OpenHandsExecutor(
        agent_server_base="http://oh:8080",
        session_api_key="test-key",
        llm_api_key="test-llm-key",
        workspace_base=tmp_path / "work",
        traces_dir=tmp_path / "agent-traces",
        client=_happy_client(),
    )


def _run_test_strategy(tmp_path, monkeypatch, context_kw: dict | None = None):
    """隔离 git 相关 env（test-strategy 默认不接 git），执行 execute 返回 StageResult。"""
    monkeypatch.delenv("DLC_GIT_REPO", raising=False)
    monkeypatch.delenv("DLC_GIT_BRANCH", raising=False)
    ctx = _context("test-strategy", **(context_kw or {}))
    return _executor(tmp_path).execute(ctx, _config(), CONVERSATION_ID)


# ----------------------------------------------------------------------
# testCodeIntent 产出（ADR-002 行动 11）
# ----------------------------------------------------------------------


def test_test_strategy_default_intent_is_none(tmp_path, monkeypatch):
    """无 env / 无 ctx 声明 → test-strategy SUCCESS 产出 testCodeIntent=none（默认 none）。"""
    monkeypatch.delenv("DLC_TEST_CODE_INTENT", raising=False)
    result = _run_test_strategy(tmp_path, monkeypatch)

    assert result.status == Status1.SUCCESS
    assert result.testCodeIntent == _TestCodeIntent.NONE


def test_test_strategy_env_automation_sets_intent(tmp_path, monkeypatch):
    """env DLC_TEST_CODE_INTENT=automation → test-strategy 产出 testCodeIntent=automation。"""
    monkeypatch.setenv("DLC_TEST_CODE_INTENT", "automation")
    result = _run_test_strategy(tmp_path, monkeypatch)

    assert result.status == Status1.SUCCESS
    assert result.testCodeIntent == _TestCodeIntent.AUTOMATION


def test_test_strategy_ctx_automation_wins_over_env(tmp_path, monkeypatch):
    """上游 ctx 已透传 automation → 沿用（显式声明优先于 env）。"""
    monkeypatch.setenv("DLC_TEST_CODE_INTENT", "none")  # env 说 none，ctx 说 automation
    result = _run_test_strategy(
        tmp_path, monkeypatch, context_kw={"testCodeIntent": _TestCodeIntent.AUTOMATION}
    )

    assert result.status == Status1.SUCCESS
    assert result.testCodeIntent == _TestCodeIntent.AUTOMATION


def test_test_strategy_ctx_none_wins_over_env_automation(tmp_path, monkeypatch):
    """ctx 显式 none + env automation → ctx 优先（none），不因 env 误判 automation。"""
    monkeypatch.setenv("DLC_TEST_CODE_INTENT", "automation")
    result = _run_test_strategy(
        tmp_path, monkeypatch, context_kw={"testCodeIntent": _TestCodeIntent.NONE}
    )

    assert result.status == Status1.SUCCESS
    assert result.testCodeIntent == _TestCodeIntent.NONE


def test_non_test_strategy_stage_does_not_attach_intent(tmp_path, monkeypatch):
    """非 test-strategy 阶段（develop）即使 env=automation 也不产出 testCodeIntent（行为不变）。"""
    monkeypatch.setenv("DLC_TEST_CODE_INTENT", "automation")
    monkeypatch.delenv("DLC_GIT_REPO", raising=False)
    monkeypatch.delenv("DLC_GIT_BRANCH", raising=False)

    result = _executor(tmp_path).execute(_context("develop"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert result.testCodeIntent is None
