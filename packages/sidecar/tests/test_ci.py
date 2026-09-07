"""缺口⑯ CI 构建集成测试：dev/test 阶段按架构 schema buildCommand 执行构建。

分层：
- ``ci_build.resolve_build_command``：buildCommand 来源（架构文档优先，env 回退）
- ``ci_build.run_build``：subprocess 执行构建（成功跳过 / 非 0 退出抛 BuildError / 超时）
- OpenHandsExecutor.execute 全链路接线：AI 产物生成后构建；
  构建成功 → SUCCESS（构建在产物所在目录执行）；构建失败 → FAILED
  （failure.code='CI_BUILD_FAILED'，reason 含 stderr 摘要）；无 buildCommand →
  跳过构建（不阻断）；非代码阶段（req）即使配置了 buildCommand 也跳过。
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from app._contracts import ArchitectureSchema, StageConfig, StageContext, Status1
from app.ci_build import BuildError, resolve_build_command, run_build
from app.openhands_executor import OpenHandsExecutor

TRACE_ID = "0123456789abcdef0123456789abcdef"
CONVERSATION_ID = "00000000-0000-0000-0000-000000000000"

# 真实可执行的构建命令（用当前解释器，保证测试环境可用）：
# - 成功：打印 build ok
# - 失败：向 stderr 写 BUILD ERROR MSG 后退出码 3（验证 reason 含 stderr 摘要）
_OK_CMD = f"{sys.executable} -c \"print('build ok')\""
_FAIL_CMD = (
    f"{sys.executable} -c \"import sys; "
    "print('BUILD ERROR MSG', file=sys.stderr); sys.exit(3)\""
)
# 带副作用（写 build_marker.txt）的成功命令：验证构建确在产物所在目录执行。
_MARKER_CMD = f"{sys.executable} -c \"open('build_marker.txt', 'w').write('built')\""


def _context(stage: str = "develop", **kw) -> StageContext:
    return StageContext(
        projectId="proj-x", stageId=stage, stageInputs=[], goalRef="GR-1",
        traceId=TRACE_ID, **kw,
    )


def _config() -> StageConfig:
    return StageConfig(templateRef={"id": "tpl", "version": "v1.0.0"}, gates=[])


def _arch_json(**extra) -> str:
    """最小合法 ArchitectureSchema JSON（必填 projectId/repo/branch）+ 可选 buildCommand。"""
    payload = {
        "projectId": "proj-x",
        "repo": "https://example.com/dlc/app.git",
        "branch": "main",
    }
    payload.update(extra)
    return json.dumps(payload)


class _FakeResponse:
    def __init__(self, status_code: int, json_data: dict | None = None, text: str = ""):
        self.status_code = status_code
        self._json_data = json_data if json_data is not None else {}
        self.text = text or json.dumps(self._json_data)

    def json(self):
        return self._json_data


class _FakeClient:
    """按 (method, url 后缀) 路由；GET status 时可挂 on_status_get 副作用（模拟 agent 写产物）。"""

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


def _happy_client(on_status_get=None) -> _FakeClient:
    client = _FakeClient(on_status_get=on_status_get)
    client.set("POST", "/api/conversations", _FakeResponse(201, {"conversation_id": CONVERSATION_ID}))
    client.set("POST", f"/api/conversations/{CONVERSATION_ID}/run", _FakeResponse(200, {}))
    client.set("GET", f"/api/conversations/{CONVERSATION_ID}", _FakeResponse(200, {"execution_status": "finished"}))
    return client


def _executor(client, tmp_path, **kw) -> OpenHandsExecutor:
    return OpenHandsExecutor(
        agent_server_base="http://oh:8080",
        session_api_key="test-key",
        llm_api_key="test-llm-key",
        workspace_base=tmp_path / "work",
        traces_dir=tmp_path / "agent-traces",
        client=client,
        **kw,
    )


def _make_remote_repo(tmp_path: Path, name: str = "remote-repo") -> Path:
    """建一个含初始提交（README.md）的本地"远端"仓库（架构文档 repo 字段的合法目标）。"""
    remote = tmp_path / name
    remote.mkdir()
    for args in (
        ["init"], ["config", "user.name", "test"], ["config", "user.email", "test@example.com"],
    ):
        subprocess.run(["git", *args], cwd=remote, capture_output=True, text=True, check=True)
    (remote / "README.md").write_text("# demo repo\n", encoding="utf-8")
    subprocess.run(["git", "add", "-A"], cwd=remote, capture_output=True, text=True, check=True)
    subprocess.run(["git", "commit", "-m", "init"], cwd=remote, capture_output=True, text=True, check=True)
    return remote


# ----------------------------------------------------------------------
# resolve_build_command：架构文档优先，env 回退
# ----------------------------------------------------------------------


def test_resolve_build_command_from_arch_document():
    context = _context(
        documents=[
            {"stageId": "architecture", "title": "架构设计", "content": _arch_json(buildCommand=_OK_CMD)}
        ]
    )
    assert resolve_build_command(context) == _OK_CMD


def test_resolve_build_command_skips_non_arch_doc_then_env(monkeypatch):
    monkeypatch.setenv("DLC_BUILD_COMMAND", _FAIL_CMD)
    # 需求文档（stageId=req）不是架构文档 → 跳过；回退 env
    context = _context(
        documents=[{"stageId": "requirement", "title": "需求", "content": _arch_json(buildCommand=_OK_CMD)}]
    )
    assert resolve_build_command(context) == _FAIL_CMD


def test_resolve_build_command_arch_doc_without_build_command_then_env(monkeypatch):
    monkeypatch.setenv("DLC_BUILD_COMMAND", _FAIL_CMD)
    # 架构文档但没有 buildCommand（可选字段）→ 跳过；回退 env
    context = _context(
        documents=[{"stageId": "architecture", "title": "架构设计", "content": _arch_json()}]
    )
    assert resolve_build_command(context) == _FAIL_CMD


def test_resolve_build_command_from_env_only(monkeypatch):
    monkeypatch.setenv("DLC_BUILD_COMMAND", _OK_CMD)
    assert resolve_build_command(_context()) == _OK_CMD


def test_resolve_build_command_none_when_unconfigured(monkeypatch):
    monkeypatch.delenv("DLC_BUILD_COMMAND", raising=False)
    assert resolve_build_command(_context()) is None


# ----------------------------------------------------------------------
# run_build：成功跳过 / 失败抛 BuildError（rc + stderr）/ 超时
# ----------------------------------------------------------------------


def test_run_build_success(tmp_path):
    run_build(_OK_CMD, tmp_path)  # 不抛即通过


def test_run_build_failure_raises_build_error(tmp_path):
    with pytest.raises(BuildError) as excinfo:
        run_build(_FAIL_CMD, tmp_path)
    msg = str(excinfo.value)
    assert "rc=3" in msg
    assert "BUILD ERROR MSG" in msg  # reason 含 stderr 摘要


def test_run_build_timeout_raises_build_error(tmp_path, monkeypatch):
    monkeypatch.setattr("app.ci_build._BUILD_TIMEOUT_S", 0.2)
    slow = f"{sys.executable} -c \"import time; time.sleep(5)\""
    with pytest.raises(BuildError) as excinfo:
        run_build(slow, tmp_path)
    assert "超时" in str(excinfo.value)


# ----------------------------------------------------------------------
# OpenHandsExecutor.execute 全链路（构建成功 / 失败折叠 FAILED / 跳过 / 文档来源）
# ----------------------------------------------------------------------


def test_execute_build_success_runs_in_workspace(tmp_path, monkeypatch):
    """构建成功：阶段 SUCCESS；构建在产物所在目录（workspace）执行。"""
    monkeypatch.setenv("DLC_BUILD_COMMAND", _MARKER_CMD)
    monkeypatch.delenv("DLC_GIT_REPO", raising=False)
    monkeypatch.delenv("DLC_GIT_BRANCH", raising=False)

    ws = tmp_path / "work" / CONVERSATION_ID

    def _agent_writes_artifact():
        (ws / "ai_output.py").write_text("print('ai')\n", encoding="utf-8")

    exe = _executor(_happy_client(on_status_get=_agent_writes_artifact), tmp_path)
    result = exe.execute(_context("develop"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert any(a.uri == "ai_output.py" for a in result.artifacts)
    # 构建确已执行且 cwd 是 workspace
    assert (ws / "build_marker.txt").exists()
    # 产物先收集后构建 → 构建输出不进入 artifacts（artifacts = AI 产物）
    assert not any(a.uri == "build_marker.txt" for a in result.artifacts)


def test_execute_build_failure_returns_ci_build_failed(tmp_path, monkeypatch):
    """构建失败：阶段 FAILED，failure.code='CI_BUILD_FAILED'，reason 含 stderr 摘要。"""
    monkeypatch.setenv("DLC_BUILD_COMMAND", _FAIL_CMD)

    ws = tmp_path / "work" / CONVERSATION_ID

    def _agent_writes_artifact():
        (ws / "ai_output.py").write_text("print('ai')\n", encoding="utf-8")

    exe = _executor(_happy_client(on_status_get=_agent_writes_artifact), tmp_path)
    result = exe.execute(_context("develop"), _config(), CONVERSATION_ID)

    assert result.status == Status1.FAILED
    assert result.failure.code == "CI_BUILD_FAILED"
    assert "BUILD ERROR MSG" in (result.failure.reason or "")
    assert "rc=3" in (result.failure.reason or "")
    assert result.artifacts == []


def test_execute_no_build_command_skips_build(tmp_path, monkeypatch):
    """无 buildCommand → 跳过构建（run_build 不被调用），阶段 SUCCESS。"""
    monkeypatch.delenv("DLC_BUILD_COMMAND", raising=False)
    monkeypatch.delenv("DLC_GIT_REPO", raising=False)
    monkeypatch.delenv("DLC_GIT_BRANCH", raising=False)

    ws = tmp_path / "work" / CONVERSATION_ID
    calls: list[str] = []

    def _agent_writes_artifact():
        (ws / "ai_output.py").write_text("print('ai')\n", encoding="utf-8")

    def _spy_run_build(command, cwd):
        calls.append(command)

    monkeypatch.setattr("app.openhands_executor.run_build", _spy_run_build)
    exe = _executor(_happy_client(on_status_get=_agent_writes_artifact), tmp_path)
    result = exe.execute(_context("develop"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert calls == [], "无 buildCommand 时不应执行构建"


def test_execute_non_code_stage_skips_build_even_with_command(tmp_path, monkeypatch):
    """非代码阶段（req）即使配置了失败的 buildCommand 也跳过构建（不阻断）。"""
    monkeypatch.setenv("DLC_BUILD_COMMAND", _FAIL_CMD)  # 若被调用必然失败

    ws = tmp_path / "work" / CONVERSATION_ID

    def _agent_writes_artifact():
        (ws / "doc.md").write_text("# 需求\n", encoding="utf-8")

    exe = _executor(_happy_client(on_status_get=_agent_writes_artifact), tmp_path)
    result = exe.execute(_context("requirement"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert any(a.uri == "doc.md" for a in result.artifacts)


@pytest.mark.skipif(shutil.which("git") is None, reason="git 未安装（架构文档 repo 字段需真实 clone）")
def test_execute_document_build_command_rejected(tmp_path, monkeypatch):
    """A4：buildCommand 来自上游文档（不可信）→ FAILED BUILD_COMMAND_UNTRUSTED，不静默执行。"""
    monkeypatch.delenv("DLC_BUILD_COMMAND", raising=False)  # 不用 env，验证文档来源被拒

    remote_src = _make_remote_repo(tmp_path)
    bare = tmp_path / "remote-bare"
    subprocess.run(
        ["git", "clone", "--bare", str(remote_src), str(bare)],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=True,
    )
    ws = tmp_path / "work" / CONVERSATION_ID
    context = _context(
        "develop",
        documents=[
            {
                "stageId": "architecture",
                "title": "架构设计",
                "content": _arch_json(repo=str(bare), branch="main", buildCommand=_MARKER_CMD),
            }
        ],
    )

    def _agent_writes_artifact():
        (ws / "ai_output.py").write_text("print('ai')\n", encoding="utf-8")

    exe = _executor(_happy_client(on_status_get=_agent_writes_artifact), tmp_path)
    result = exe.execute(context, _config(), CONVERSATION_ID)

    assert result.status == Status1.FAILED
    assert result.failure.code == "BUILD_COMMAND_UNTRUSTED"
    assert result.failure.retryable is False
    assert not (ws / "build_marker.txt").exists(), "文档来源 buildCommand 不得被执行"
    assert result.gitRef is None, "文档来源 buildCommand 被拒后不应 push"


@pytest.mark.skipif(shutil.which("git") is None, reason="git 未安装（架构 schema repo 字段需真实 clone）")
def test_execute_archschema_build_command_allowed(tmp_path, monkeypatch):
    """A4：buildCommand 来自结构化 archSchema（可信）→ 直跑 + 构建 + push → gitRef。"""
    monkeypatch.delenv("DLC_BUILD_COMMAND", raising=False)

    remote_src = _make_remote_repo(tmp_path)
    bare = tmp_path / "remote-bare"
    subprocess.run(
        ["git", "clone", "--bare", str(remote_src), str(bare)],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=True,
    )
    ws = tmp_path / "work" / CONVERSATION_ID
    arch = ArchitectureSchema(
        projectId="proj-x", repo=str(bare), branch="main", buildCommand=_MARKER_CMD
    )
    context = _context("develop", archSchema=arch)

    def _agent_writes_artifact():
        (ws / "ai_output.py").write_text("print('ai')\n", encoding="utf-8")

    exe = _executor(_happy_client(on_status_get=_agent_writes_artifact), tmp_path)
    result = exe.execute(context, _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert (ws / "build_marker.txt").exists(), "archSchema 来源 buildCommand 应执行"
    assert result.gitRef is not None and result.gitRef.repo == str(bare)


def test_execute_build_runs_in_sandbox_when_readonly(tmp_path, monkeypatch):
    """readOnly 模式：构建在沙箱目录执行（产物所在目录 = 沙箱）。"""
    monkeypatch.setenv("DLC_BUILD_COMMAND", _MARKER_CMD)

    sandbox = tmp_path / "sandbox-root"
    sandbox_ws = sandbox / CONVERSATION_ID

    def _agent_writes_artifact():
        sandbox_ws.mkdir(parents=True, exist_ok=True)
        (sandbox_ws / "out.md").write_text("# out", encoding="utf-8")

    exe = _executor(
        _happy_client(on_status_get=_agent_writes_artifact), tmp_path,
        read_only=True, sandbox_root=sandbox,
    )
    result = exe.execute(_context("develop"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert (sandbox_ws / "build_marker.txt").exists(), "构建应在沙箱目录执行"
    assert any(a.uri == "out.md" for a in result.artifacts)
