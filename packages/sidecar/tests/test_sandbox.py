"""G-16 沙箱只读测试（WBS 5.6）：readOnly 时产物路径强制落到 sandbox_root，非 readOnly 保持原行为。

覆盖：
- readOnly=True：产物只从沙箱收集（workspace 只读，不产出产物）；路径强制在 sandbox_root 内
- readOnly 缺省/False：保持原行为（产物从 workspace 收集，不建沙箱）
- DLC_WORKSPACE_READONLY=1 环境变量开启只读
- prompt 注入「工作区只读，产物写入请走沙箱目录」约束
- SandboxConfig（_contracts.py 可选 sandboxRoot/readOnly 字段说明）默认值
"""

from __future__ import annotations

import json

import pytest

from app._contracts import SandboxConfig, StageConfig, StageContext, Status1
from app.openhands_executor import OpenHandsError, OpenHandsExecutor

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
    """按 (method, url 前缀) 路由到预设响应（与 test_openhands_executor 同构，最小化自包含）。"""

    def __init__(self):
        self.handlers: dict[tuple[str, str], _FakeResponse] = {}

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
        return self._find("GET", url)


def _context(stage: str = "dev") -> StageContext:
    return StageContext(
        projectId="proj-x", stageId=stage, stageInputs=[], goalRef="GR-1", traceId=TRACE_ID
    )


def _config() -> StageConfig:
    return StageConfig(templateRef={"id": "tpl", "version": "v1.0.0"}, gates=[])


def _finished_client() -> _FakeClient:
    client = _FakeClient()
    client.set("POST", "/api/conversations", _FakeResponse(201, {"conversation_id": CONVERSATION_ID}))
    client.set("POST", "/api/conversations/%s/run" % CONVERSATION_ID, _FakeResponse(200, {}))
    client.set("GET", "/api/conversations/%s" % CONVERSATION_ID, _FakeResponse(200, {"execution_status": "finished"}))
    return client


def _executor(client: _FakeClient, tmp_path, **kw) -> OpenHandsExecutor:
    return OpenHandsExecutor(
        agent_server_base="http://oh:8080",
        session_api_key="test-key",
        llm_api_key="test-llm-key",
        workspace_base=tmp_path / "workspace",
        sandbox_root=tmp_path / "sandbox",
        client=client,
        **kw,
    )


# --------------------------------------------------------------------------
# readOnly=True：产物路径强制落到 sandbox_root
# --------------------------------------------------------------------------


def test_read_only_collects_artifacts_from_sandbox_only(tmp_path):
    client = _finished_client()
    exe = _executor(client, tmp_path, read_only=True)

    # workspace 里预置「既有文件」（只读，模拟生产工作区，不应被当产物收走）
    ws = tmp_path / "workspace" / CONVERSATION_ID
    ws.mkdir(parents=True, exist_ok=True)
    (ws / "existing.md").write_text("pre-existing read-only file", encoding="utf-8")

    # 沙箱里是 agent 真实写入的产物
    sb = tmp_path / "sandbox" / CONVERSATION_ID
    sb.mkdir(parents=True, exist_ok=True)
    (sb / "output.md").write_text("# sandbox artifact", encoding="utf-8")

    result = exe.execute(_context("req"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert [a.uri for a in result.artifacts] == ["output.md"]  # 只收沙箱产物
    assert "existing.md" not in [a.uri for a in result.artifacts]  # 工作区只读不收


def test_read_only_artifact_path_must_be_within_sandbox_root(tmp_path):
    """越权路径（sandbox_root 之外）→ OpenHandsError（路径强制）。"""
    outside = tmp_path / "elsewhere" / "evil.md"
    outside.parent.mkdir(parents=True, exist_ok=True)
    with pytest.raises(OpenHandsError, match="不在可写根"):
        OpenHandsExecutor._assert_within_root(
            tmp_path / "sandbox", outside, "产物路径"
        )


def test_read_only_ensure_sandbox_creates_dir_under_root(tmp_path):
    exe = _executor(_finished_client(), tmp_path, read_only=True)
    d = exe._ensure_sandbox("proj-x", CONVERSATION_ID)
    assert d == tmp_path / "sandbox" / CONVERSATION_ID
    assert d.is_dir()


# --------------------------------------------------------------------------
# 非 readOnly：保持原行为（产物从 workspace 收集，不建沙箱）
# --------------------------------------------------------------------------


def test_not_read_only_preserves_original_behavior(tmp_path):
    client = _finished_client()
    exe = _executor(client, tmp_path)  # 缺省 read_only=False

    ws = tmp_path / "workspace" / CONVERSATION_ID
    ws.mkdir(parents=True, exist_ok=True)
    (ws / "main.py").write_text("print('hi')\n", encoding="utf-8")

    result = exe.execute(_context("dev"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert [a.uri for a in result.artifacts] == ["main.py"]
    # 非只读不创建沙箱目录（原行为零副作用）
    assert not (tmp_path / "sandbox").exists()


def test_read_only_false_explicit_same_as_default(tmp_path):
    client = _finished_client()
    exe = _executor(client, tmp_path, read_only=False)
    assert exe.read_only is False


# --------------------------------------------------------------------------
# 环境变量 DLC_WORKSPACE_READONLY=1
# --------------------------------------------------------------------------


def test_read_only_env_var_enables(monkeypatch, tmp_path):
    monkeypatch.setenv("DLC_WORKSPACE_READONLY", "1")
    client = _finished_client()
    exe = _executor(client, tmp_path)  # 构造参数未给 → 读环境变量
    assert exe.read_only is True

    sb = tmp_path / "sandbox" / CONVERSATION_ID
    sb.mkdir(parents=True, exist_ok=True)
    (sb / "out.md").write_text("x", encoding="utf-8")
    result = exe.execute(_context("req"), _config(), CONVERSATION_ID)
    assert [a.uri for a in result.artifacts] == ["out.md"]


def test_read_only_env_var_absent_disables(monkeypatch, tmp_path):
    monkeypatch.delenv("DLC_WORKSPACE_READONLY", raising=False)
    exe = _executor(_finished_client(), tmp_path)
    assert exe.read_only is False


def test_constructor_param_overrides_env(monkeypatch, tmp_path):
    monkeypatch.setenv("DLC_WORKSPACE_READONLY", "1")
    exe = _executor(_finished_client(), tmp_path, read_only=False)
    assert exe.read_only is False  # 构造参数优先


# --------------------------------------------------------------------------
# prompt 注入沙箱只读约束
# --------------------------------------------------------------------------


def test_read_only_prompt_injects_constraint(tmp_path):
    exe = _executor(_finished_client(), tmp_path, read_only=True)
    sb = tmp_path / "sandbox" / CONVERSATION_ID
    prompt = exe._build_prompt(_context("req"), sandbox_dir=sb)
    assert "沙箱只读约束（G-16）" in prompt
    assert "工作区为只读" in prompt
    assert str(sb) in prompt  # 产物写入请走沙箱目录
    assert "防 AI 越权写生产文件" in prompt


def test_not_read_only_prompt_has_no_sandbox_constraint(tmp_path):
    exe = _executor(_finished_client(), tmp_path)
    prompt = exe._build_prompt(_context("req"))
    assert "沙箱只读约束" not in prompt


# --------------------------------------------------------------------------
# SandboxConfig（_contracts.py 可选字段说明）
# --------------------------------------------------------------------------


def test_sandbox_config_defaults():
    cfg = SandboxConfig()
    assert cfg.readOnly is False
    assert cfg.sandboxRoot == "/tmp/dlc-sandbox"


def test_sandbox_config_overrides():
    cfg = SandboxConfig(readOnly=True, sandboxRoot="/srv/dlc/sandbox")
    assert cfg.readOnly is True
    assert cfg.sandboxRoot == "/srv/dlc/sandbox"
