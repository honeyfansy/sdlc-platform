"""缺口⑧ git 集成测试：clone → checkout branch → commit（真实本地临时 git 仓库）。

用 subprocess 起本地临时仓库（``git init`` + 一个初始文件）验证：
- ``git_workspace.clone_workspace``：clone + 非默认分支 checkout -b（写代码前）
- ``git_workspace.commit_workspace``：add -A + commit "feat({stageId}): AI 产物"（写完后）
- ``resolve_repo_branch``：架构文档（documents）优先、环境变量 DLC_GIT_REPO/BRANCH 回退
- OpenHandsExecutor.execute 全链路接线：clone → agent 写产物 → collect → commit；
  readOnly 不 clone 不 commit；clone 失败折叠 FAILED。

无 git 环境时整模块跳过（skip 并说明：git 未安装）。
"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from app._contracts import StageConfig, StageContext, Status1
from app.git_workspace import (
    GitError,
    clone_workspace,
    commit_workspace,
    resolve_repo_branch,
)
from app.openhands_executor import OpenHandsExecutor

pytestmark = pytest.mark.skipif(
    shutil.which("git") is None,
    reason="git 未安装（git 集成测试需要系统 git，subprocess 调 git）",
)

TRACE_ID = "0123456789abcdef0123456789abcdef"
CONVERSATION_ID = "00000000-0000-0000-0000-000000000000"


# ----------------------------------------------------------------------
# 测试工具：本地临时 git 仓库 + fake Agent Server 客户端
# ----------------------------------------------------------------------


def _git(args: list[str], cwd: Path) -> str:
    """测试侧 git 助手（断言成功并返回 stdout）。"""
    proc = subprocess.run(
        ["git", "-C", str(cwd), *args], capture_output=True, text=True
    )
    assert proc.returncode == 0, f"git {' '.join(args)} 失败: {proc.stderr}"
    return proc.stdout.strip()


def _make_remote_repo(tmp_path: Path, name: str = "remote-repo") -> Path:
    """建一个含初始提交（README.md）的本地"远端"仓库。"""
    remote = tmp_path / name
    remote.mkdir()
    _git(["init"], remote)
    _git(["config", "user.name", "test"], remote)
    _git(["config", "user.email", "test@example.com"], remote)
    (remote / "README.md").write_text("# demo repo\n", encoding="utf-8")
    _git(["add", "-A"], remote)
    _git(["commit", "-m", "init"], remote)
    return remote


def _context(stage: str = "dev", **kw) -> StageContext:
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


def _happy_client(on_status_get=None) -> _FakeClient:
    client = _FakeClient(on_status_get=on_status_get)
    client.set("POST", "/api/conversations", _FakeResponse(201, {"conversation_id": CONVERSATION_ID}))
    client.set("POST", f"/api/conversations/{CONVERSATION_ID}/run", _FakeResponse(200, {}))
    client.set("GET", f"/api/conversations/{CONVERSATION_ID}", _FakeResponse(200, {"execution_status": "finished"}))
    return client


# ----------------------------------------------------------------------
# clone_workspace / commit_workspace
# ----------------------------------------------------------------------


def test_clone_checkout_commit_flow(tmp_path):
    """核心流程：clone → checkout -b feature/ai → 写产物 → commit（commit message 含 stageId）。"""
    remote = _make_remote_repo(tmp_path)
    dest = tmp_path / "ws"
    default_branch = _git(["rev-parse", "--abbrev-ref", "HEAD"], remote)

    clone_workspace(str(remote), "feature/ai", dest)

    assert (dest / ".git").exists()
    assert _git(["rev-parse", "--abbrev-ref", "HEAD"], dest) == "feature/ai"
    assert (dest / "README.md").read_text(encoding="utf-8") == "# demo repo\n"
    assert default_branch != "feature/ai"  # 默认分支被跳过 checkout 的前提成立

    # agent 写产物后 commit
    (dest / "ai_output.py").write_text("print('ai')\n", encoding="utf-8")
    assert commit_workspace(dest, "dev") is True

    assert _git(["log", "-1", "--pretty=%s"], dest) == "feat(dev): AI 产物"
    assert "ai_output.py" in _git(["ls-files"], dest).splitlines()


def test_clone_skips_checkout_when_branch_is_default(tmp_path):
    remote = _make_remote_repo(tmp_path)
    default_branch = _git(["rev-parse", "--abbrev-ref", "HEAD"], remote)

    dest = tmp_path / "ws-default"
    clone_workspace(str(remote), default_branch, dest)  # 分支=默认 → 不 checkout -b

    assert _git(["rev-parse", "--abbrev-ref", "HEAD"], dest) == default_branch


def test_clone_is_idempotent_skips_second_clone(tmp_path):
    remote = _make_remote_repo(tmp_path)
    dest = tmp_path / "ws-idem"
    clone_workspace(str(remote), None, dest)
    # 已有 .git → 第二次直接跳过 clone，不报错
    clone_workspace(str(remote), None, dest)
    assert _git(["rev-parse", "--abbrev-ref", "HEAD"], dest)


def test_clone_failure_raises_git_error(tmp_path):
    with pytest.raises(GitError):
        clone_workspace("/nonexistent/dlc-missing-repo", None, tmp_path / "ws-bad")


def test_commit_non_git_dir_returns_false(tmp_path):
    assert commit_workspace(tmp_path, "dev") is False


def test_commit_no_changes_returns_false(tmp_path):
    remote = _make_remote_repo(tmp_path)
    dest = tmp_path / "ws-empty"
    clone_workspace(str(remote), None, dest)
    # 无任何新产物 → nothing to commit，旁路返回 False（不抛）
    assert commit_workspace(dest, "dev") is False


# ----------------------------------------------------------------------
# resolve_repo_branch：架构文档优先，env 回退
# ----------------------------------------------------------------------


def test_resolve_repo_branch_from_arch_document():
    arch_json = json.dumps(
        {
            "projectId": "proj-x",
            "repo": "https://example.com/dlc/app.git",
            "branch": "feature/ai-dev",
            "services": ["postgres"],
        }
    )
    context = _context(
        documents=[{"stageId": "arch", "title": "架构设计", "content": arch_json}]
    )
    assert resolve_repo_branch(context) == ("https://example.com/dlc/app.git", "feature/ai-dev")


def test_resolve_repo_branch_skips_non_arch_doc_then_env(monkeypatch):
    # 需求文档（stageId=req）不是架构文档 → 跳过；回退 env
    monkeypatch.setenv("DLC_GIT_REPO", "https://example.com/env/repo.git")
    monkeypatch.setenv("DLC_GIT_BRANCH", "env-branch")
    context = _context(
        documents=[{"stageId": "req", "title": "需求", "content": json.dumps({"repo": "x"})}]
    )
    assert resolve_repo_branch(context) == ("https://example.com/env/repo.git", "env-branch")


def test_resolve_repo_branch_skips_non_json_arch_doc_then_env(monkeypatch):
    # 架构文档但 content 是 markdown（非 JSON）→ 解析失败跳过 → 回退 env
    monkeypatch.setenv("DLC_GIT_REPO", "https://example.com/env/repo.git")
    monkeypatch.setenv("DLC_GIT_BRANCH", "env-branch")
    context = _context(
        documents=[{"stageId": "arch", "title": "架构设计", "content": "# 架构\n无 JSON"}]
    )
    assert resolve_repo_branch(context) == ("https://example.com/env/repo.git", "env-branch")


def test_resolve_repo_branch_from_env_only(monkeypatch):
    monkeypatch.setenv("DLC_GIT_REPO", "https://example.com/env/repo.git")
    monkeypatch.setenv("DLC_GIT_BRANCH", "env-branch")
    assert resolve_repo_branch(_context()) == ("https://example.com/env/repo.git", "env-branch")


def test_resolve_repo_branch_none_when_unconfigured(monkeypatch):
    monkeypatch.delenv("DLC_GIT_REPO", raising=False)
    monkeypatch.delenv("DLC_GIT_BRANCH", raising=False)
    assert resolve_repo_branch(_context()) == (None, None)


# ----------------------------------------------------------------------
# OpenHandsExecutor.execute 全链路（clone 前置 / commit 收尾 / readOnly / 失败折叠）
# ----------------------------------------------------------------------


def _executor(client, tmp_path, **kw) -> OpenHandsExecutor:
    return OpenHandsExecutor(
        agent_server_base="http://oh:8080",
        session_api_key="test-key",
        llm_api_key="test-llm-key",
        workspace_base=tmp_path / "work",
        client=client,
        **kw,
    )


def test_execute_clones_then_commits_artifact(tmp_path, monkeypatch):
    """全链路：写代码前 clone + checkout -b；agent 写完产物后 commit 到该分支。"""
    remote = _make_remote_repo(tmp_path)
    monkeypatch.setenv("DLC_GIT_REPO", str(remote))
    monkeypatch.setenv("DLC_GIT_BRANCH", "feature/ai-dev")

    ws = tmp_path / "work" / CONVERSATION_ID

    def _agent_writes_artifact():
        (ws / "ai_output.py").write_text("print('ai')\n", encoding="utf-8")

    exe = _executor(_happy_client(on_status_get=_agent_writes_artifact), tmp_path)
    result = exe.execute(_context("dev"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert (ws / ".git").exists(), "写代码前应已 clone 仓库"
    assert _git(["rev-parse", "--abbrev-ref", "HEAD"], ws) == "feature/ai-dev"
    assert any(a.uri == "ai_output.py" for a in result.artifacts)
    # 产物已真实 commit 到分支
    assert _git(["log", "-1", "--pretty=%s"], ws) == "feat(dev): AI 产物"
    assert "ai_output.py" in _git(["ls-files"], ws).splitlines()


def test_execute_readonly_skips_clone_and_commit(tmp_path, monkeypatch):
    """沙箱只读兼容：readOnly 模式不 clone 不 commit（工作区只读，产物走沙箱）。"""
    remote = _make_remote_repo(tmp_path)
    monkeypatch.setenv("DLC_GIT_REPO", str(remote))
    monkeypatch.setenv("DLC_GIT_BRANCH", "feature/ai-dev")

    ws = tmp_path / "work" / CONVERSATION_ID
    sandbox = tmp_path / "sandbox-root"

    def _agent_writes_artifact():
        (sandbox / CONVERSATION_ID).mkdir(parents=True, exist_ok=True)
        (sandbox / CONVERSATION_ID / "out.md").write_text("# out", encoding="utf-8")

    exe = _executor(
        _happy_client(on_status_get=_agent_writes_artifact), tmp_path,
        read_only=True, sandbox_root=sandbox,
    )
    result = exe.execute(_context("req"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert not (ws / ".git").exists(), "readOnly 模式不 clone"
    assert not (ws / "README.md").exists(), "readOnly 模式工作区应为空（未 clone）"
    assert any(a.uri == "out.md" for a in result.artifacts)


def test_execute_clone_failure_folds_to_failed(tmp_path, monkeypatch):
    """clone 失败 → GitError → OpenHandsError → 契约 FAILED（不穿透路由）。"""
    monkeypatch.setenv("DLC_GIT_REPO", "/nonexistent/dlc-missing-repo")
    monkeypatch.setenv("DLC_GIT_BRANCH", "feature/ai-dev")

    exe = _executor(_happy_client(), tmp_path)
    result = exe.execute(_context("dev"), _config(), CONVERSATION_ID)

    assert result.status == Status1.FAILED
    assert "git clone" in (result.failure.reason or "")
