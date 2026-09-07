"""G-16 沙箱只读测试（WBS 5.6）：readOnly 时产物路径强制落到 sandbox_root，非 readOnly 保持原行为。

覆盖：
- readOnly=True：产物只从沙箱收集（workspace 只读，不产出产物）；路径强制在 sandbox_root 内
- **#13 OS 级只读**：readOnly 时 workspace 树递归 chmod 只读（写抛错），沙箱目录保持可写
- readOnly 缺省/False：保持原行为（产物从 workspace 收集，不建沙箱，工作区可写）
- DLC_WORKSPACE_READONLY=1 环境变量开启只读
- prompt 注入「工作区只读，产物写入请走沙箱目录」约束
- SandboxConfig（_contracts.py 可选 sandboxRoot/readOnly 字段说明）默认值
"""

from __future__ import annotations

import json
import os

import pytest

from app._contracts import SandboxConfig, StageConfig, StageContext, Status1
from app.openhands_executor import OpenHandsError, OpenHandsExecutor

TRACE_ID = "0123456789abcdef0123456789abcdef"
CONVERSATION_ID = "00000000-0000-0000-0000-000000000000"

# #13 OS 级只读用文件权限近似容器只读挂载：root 用户可绕过文件权限（写不抛错），
# 权限断言仅在普通用户下成立。
_IS_ROOT = hasattr(os, "geteuid") and os.geteuid() == 0


class _FakeResponse:
    def __init__(self, status_code: int, json_data: dict | None = None, text: str = ""):
        self.status_code = status_code
        self._json_data = json_data if json_data is not None else {}
        self.text = text or json.dumps(self._json_data)

    def json(self):
        return self._json_data


class _FakeClient:
    """按 (method, url 前缀) 路由到预设响应（与 test_openhands_executor 同构，最小化自包含）。"""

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
        """httpx.Client.request 同构入口（Phase 4 退避重试经 _request 统一走 request）。"""
        if method == "GET":
            return self.get(url, headers=kwargs.get("headers"))
        return self.post(url, json=kwargs.get("json"), headers=kwargs.get("headers"))


def _context(stage: str = "develop") -> StageContext:
    return StageContext(
        projectId="proj-x", stageId=stage, stageInputs=[], goalRef="GR-1", traceId=TRACE_ID
    )


def _config() -> StageConfig:
    return StageConfig(templateRef={"id": "tpl", "version": "v1.0.0"}, gates=[])


def _finished_client(on_status_get=None) -> _FakeClient:
    client = _FakeClient(on_status_get=on_status_get)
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
        traces_dir=tmp_path / "agent-traces",
        client=client,
        **kw,
    )


# --------------------------------------------------------------------------
# readOnly=True：产物路径强制落到 sandbox_root
# --------------------------------------------------------------------------


def test_read_only_collects_artifacts_from_sandbox_only(tmp_path):
    sb = tmp_path / "sandbox" / CONVERSATION_ID

    def _agent_writes():
        sb.mkdir(parents=True, exist_ok=True)
        (sb / "output.md").write_text("# sandbox artifact", encoding="utf-8")

    client = _finished_client(on_status_get=_agent_writes)
    exe = _executor(client, tmp_path, read_only=True)

    # workspace 里预置「既有文件」（只读，模拟生产工作区，不应被当产物收走）
    ws = tmp_path / "workspace" / CONVERSATION_ID
    ws.mkdir(parents=True, exist_ok=True)
    (ws / "existing.md").write_text("pre-existing read-only file", encoding="utf-8")

    result = exe.execute(_context("requirement"), _config(), CONVERSATION_ID)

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
# #13 OS 级只读：readOnly 时 workspace 树 chmod 只读，沙箱保持可写
# --------------------------------------------------------------------------


@pytest.mark.skipif(_IS_ROOT, reason="root 可绕过文件权限（#13 权限近似不生效，需容器只读挂载）")
def test_read_only_workspace_os_readonly(tmp_path):
    """#13 OS 级只读：readOnly 时 workspace 文件/目录 OS 级只读（写抛错），沙箱仍可写。"""
    client = _finished_client()
    exe = _executor(client, tmp_path, read_only=True)

    ws = tmp_path / "workspace" / CONVERSATION_ID
    ws.mkdir(parents=True, exist_ok=True)
    (ws / "existing.md").write_text("pre-existing", encoding="utf-8")

    result = exe.execute(_context("requirement"), _config(), CONVERSATION_ID)
    assert result.status == Status1.SUCCESS

    # workspace 既有文件：覆盖写抛错（chmod 后不可写）
    with pytest.raises(PermissionError):
        (ws / "existing.md").write_text("overwrite", encoding="utf-8")
    # workspace 目录：新建文件也被 OS 拒绝（目录只读 → 无法增删条目）
    with pytest.raises(PermissionError):
        (ws / "new.md").write_text("nope", encoding="utf-8")
    # 沙箱目录保持可写（产物收集与 AI 写入不受影响）
    sb = tmp_path / "sandbox" / CONVERSATION_ID
    (sb / "out.md").write_text("# out", encoding="utf-8")
    assert (sb / "out.md").read_text(encoding="utf-8") == "# out"


def test_read_only_sandbox_root_stays_writable(tmp_path):
    """#13：只读 chmod 只作用于 workspace 树，不 touch 沙箱根（sandbox_root 可写）。"""
    client = _finished_client()
    exe = _executor(client, tmp_path, read_only=True)

    ws = tmp_path / "workspace" / CONVERSATION_ID
    ws.mkdir(parents=True, exist_ok=True)
    (ws / "a.md").write_text("a", encoding="utf-8")

    result = exe.execute(_context("requirement"), _config(), CONVERSATION_ID)
    assert result.status == Status1.SUCCESS

    # 沙箱根自身（tmp_path/sandbox）仍可写
    (tmp_path / "sandbox" / "extra.md").write_text("extra", encoding="utf-8")
    assert (tmp_path / "sandbox" / "extra.md").exists()
    # 后续读 workspace 不受影响（只读不阻读）
    assert (ws / "a.md").read_text(encoding="utf-8") == "a"


def test_not_read_only_workspace_stays_writable(tmp_path):
    """#13：非 readOnly 不 chmod，workspace 保持可写（含 readOnly 遗留恢复由 _ensure_workspace 处理）。"""
    client = _finished_client()
    exe = _executor(client, tmp_path)  # 缺省 read_only=False

    ws = tmp_path / "workspace" / CONVERSATION_ID
    ws.mkdir(parents=True, exist_ok=True)
    (ws / "a.md").write_text("a", encoding="utf-8")

    result = exe.execute(_context("requirement"), _config(), CONVERSATION_ID)
    assert result.status == Status1.SUCCESS
    (ws / "b.md").write_text("b", encoding="utf-8")  # 仍可写
    assert (ws / "b.md").exists()


def test_non_read_only_recovers_stale_readonly_workspace(tmp_path):
    """#13 防御：readOnly 运行遗留的只读 workspace，非 readOnly 运行恢复 owner 写位（不阻断写）。"""
    ws = tmp_path / "workspace" / CONVERSATION_ID
    ws.mkdir(parents=True, exist_ok=True)
    (ws / "a.md").write_text("a", encoding="utf-8")

    # 第一次：readOnly 运行 → workspace 树 chmod 只读
    ro = _executor(_finished_client(), tmp_path, read_only=True)
    assert ro.execute(_context("requirement"), _config(), CONVERSATION_ID).status == Status1.SUCCESS

    # 第二次：非 readOnly 运行同一 conversation → 恢复写位，写产物不被阻断
    rw = _executor(_finished_client(), tmp_path)
    assert rw.execute(_context("requirement"), _config(), CONVERSATION_ID).status == Status1.SUCCESS
    (ws / "b.md").write_text("b", encoding="utf-8")
    assert (ws / "b.md").exists()


# --------------------------------------------------------------------------
# 非 readOnly：保持原行为（产物从 workspace 收集，不建沙箱）
# --------------------------------------------------------------------------


def test_not_read_only_preserves_original_behavior(tmp_path):
    client = _finished_client()
    exe = _executor(client, tmp_path)  # 缺省 read_only=False

    ws = tmp_path / "workspace" / CONVERSATION_ID
    ws.mkdir(parents=True, exist_ok=True)
    (ws / "main.py").write_text("print('hi')\n", encoding="utf-8")

    result = exe.execute(_context("develop"), _config(), CONVERSATION_ID)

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
    sb = tmp_path / "sandbox" / CONVERSATION_ID

    def _agent_writes():
        sb.mkdir(parents=True, exist_ok=True)
        (sb / "out.md").write_text("x", encoding="utf-8")

    client = _finished_client(on_status_get=_agent_writes)
    exe = _executor(client, tmp_path)  # 构造参数未给 → 读环境变量
    assert exe.read_only is True

    result = exe.execute(_context("requirement"), _config(), CONVERSATION_ID)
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
    prompt = exe._build_prompt(_context("requirement"), sandbox_dir=sb)
    assert "沙箱只读约束（G-16）" in prompt
    assert "工作区为只读" in prompt
    assert str(sb) in prompt  # 产物写入请走沙箱目录
    assert "防 AI 越权写生产文件" in prompt


def test_not_read_only_prompt_has_no_sandbox_constraint(tmp_path):
    exe = _executor(_finished_client(), tmp_path)
    prompt = exe._build_prompt(_context("requirement"))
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
