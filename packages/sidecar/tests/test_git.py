"""缺口⑧ git 集成测试：clone → checkout branch → commit（真实本地临时 git 仓库）。

用 subprocess 起本地临时仓库（``git init`` + 一个初始文件）验证：
- ``git_workspace.clone_workspace``：clone + 非默认分支 checkout -b（写代码前）
- ``git_workspace.commit_workspace``：add -A + commit "feat({stageId}): AI 产物"（写完后）
- ``resolve_repo_branch``：架构文档（documents）优先、环境变量 DLC_GIT_REPO/BRANCH 回退
- D1 SSH 凭据（按团队 + 指纹 + 本地资源隔离）：``resolve_ssh_auth`` 按 teamId 解析 key
  路径、GIT_SSH_COMMAND 注入、DLC_SSH_KNOWN_HOSTS / ssh-keyscan 指纹、per-task 隔离
- D2 commit 作者绑定负责人：``commit_workspace`` author 参数 + ``resolve_commit_author``
  （context.author / DLC_COMMIT_AUTHOR_NAME → username@pkfare.com），缺省回退兜底
- OpenHandsExecutor.execute 全链路接线：clone → agent 写产物 → collect → commit；
  readOnly 不 clone 不 commit；clone 失败折叠 FAILED。

无 git 环境时整模块跳过（skip 并说明：git 未安装）。
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

from app import git_workspace as gw
from app._contracts import StageConfig, StageContext, Status1
from app.git_workspace import (
    GitError,
    clone_workspace,
    commit_workspace,
    resolve_commit_author,
    resolve_repo_branch,
    resolve_ssh_auth,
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


def _context(stage: str = "develop", **kw) -> StageContext:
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
    assert commit_workspace(dest, "develop") is True

    assert _git(["log", "-1", "--pretty=%s"], dest) == "feat(develop): AI 产物"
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
    assert commit_workspace(tmp_path, "develop") is False


def test_commit_no_changes_returns_false(tmp_path):
    remote = _make_remote_repo(tmp_path)
    dest = tmp_path / "ws-empty"
    clone_workspace(str(remote), None, dest)
    # 无任何新产物 → nothing to commit，旁路返回 False（不抛）
    assert commit_workspace(dest, "develop") is False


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
        documents=[{"stageId": "architecture", "title": "架构设计", "content": arch_json}]
    )
    assert resolve_repo_branch(context) == ("https://example.com/dlc/app.git", "feature/ai-dev")


def test_resolve_repo_branch_skips_non_arch_doc_then_env(monkeypatch):
    # 需求文档（stageId=req）不是架构文档 → 跳过；回退 env
    monkeypatch.setenv("DLC_GIT_REPO", "https://example.com/env/repo.git")
    monkeypatch.setenv("DLC_GIT_BRANCH", "env-branch")
    context = _context(
        documents=[{"stageId": "requirement", "title": "需求", "content": json.dumps({"repo": "x"})}]
    )
    assert resolve_repo_branch(context) == ("https://example.com/env/repo.git", "env-branch")


def test_resolve_repo_branch_skips_non_json_arch_doc_then_env(monkeypatch):
    # 架构文档但 content 是 markdown（非 JSON）→ 解析失败跳过 → 回退 env
    monkeypatch.setenv("DLC_GIT_REPO", "https://example.com/env/repo.git")
    monkeypatch.setenv("DLC_GIT_BRANCH", "env-branch")
    context = _context(
        documents=[{"stageId": "architecture", "title": "架构设计", "content": "# 架构\n无 JSON"}]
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
# D1 SSH 凭据（按团队 + 指纹 + 本地资源隔离）
# ----------------------------------------------------------------------


def test_resolve_ssh_auth_from_env(monkeypatch):
    """D1：DLC_SSH_KEY_DIR + DLC_TEAM_ID → 按团队 key 路径 {keyDir}/{teamId}/id_rsa。"""
    monkeypatch.setenv("DLC_SSH_KEY_DIR", "/keys")
    monkeypatch.setenv("DLC_TEAM_ID", "team-a")
    key, known_hosts = resolve_ssh_auth(_context())
    assert key == Path("/keys/team-a/id_rsa")
    assert known_hosts is None


def test_resolve_ssh_auth_context_teamid_preferred(monkeypatch):
    """D1：context.teamId 优先于环境变量（按任务/团队上下文解析）。"""
    monkeypatch.setenv("DLC_SSH_KEY_DIR", "/keys")
    monkeypatch.setenv("DLC_TEAM_ID", "team-env")
    ctx = SimpleNamespace(teamId="team-ctx", projectId="proj-x", documents=[])
    key, _ = resolve_ssh_auth(ctx)
    assert key == Path("/keys/team-ctx/id_rsa")


def test_resolve_ssh_auth_known_hosts_env(monkeypatch):
    """D1：DLC_SSH_KNOWN_HOSTS 透传为指纹源（文件路径或 host[:port]）。"""
    monkeypatch.setenv("DLC_SSH_KEY_DIR", "/keys")
    monkeypatch.setenv("DLC_TEAM_ID", "team-a")
    monkeypatch.setenv("DLC_SSH_KNOWN_HOSTS", "github.com")
    key, known_hosts = resolve_ssh_auth(_context())
    assert key == Path("/keys/team-a/id_rsa")
    assert known_hosts == "github.com"


def test_resolve_ssh_auth_none_when_unconfigured(monkeypatch):
    """D1：未配置 key 目录/teamId → (None, None)（不注入 GIT_SSH_COMMAND，原行为不变）。"""
    monkeypatch.delenv("DLC_SSH_KEY_DIR", raising=False)
    monkeypatch.delenv("DLC_TEAM_ID", raising=False)
    monkeypatch.delenv("DLC_SSH_KNOWN_HOSTS", raising=False)
    assert resolve_ssh_auth(_context()) == (None, None)


def test_git_ssh_env_injects_key_and_options(tmp_path):
    """D1：GIT_SSH_COMMAND 含 -i {key}、IdentitiesOnly=yes、StrictHostKeyChecking=accept-new。"""
    key = tmp_path / "keys" / "team-a" / "id_rsa"
    key.parent.mkdir(parents=True)
    env = gw._git_ssh_env(tmp_path / "ws", key, None)
    cmd = env["GIT_SSH_COMMAND"]
    assert cmd.startswith("ssh -i ")
    assert str(key) in cmd
    assert "IdentitiesOnly=yes" in cmd
    assert "StrictHostKeyChecking=accept-new" in cmd
    assert "UserKnownHostsFile" not in cmd  # 无指纹源 → accept-new 兜底


def test_git_ssh_env_uses_existing_known_hosts_file(tmp_path):
    """D1：DLC_SSH_KNOWN_HOSTS 为既有文件 → 直接作为 UserKnownHostsFile（操作者预置指纹）。"""
    kh = tmp_path / "known_hosts"
    kh.write_text("github.com ssh-ed25519 AAAAFINGERPRINT\n", encoding="utf-8")
    env = gw._git_ssh_env(tmp_path / "ws", tmp_path / "key", str(kh))
    assert f"UserKnownHostsFile={kh}" in env["GIT_SSH_COMMAND"]


def test_known_hosts_file_keyscan_per_task(tmp_path, monkeypatch):
    """D1 指纹 + 本地资源隔离：host 源 → ssh-keyscan 生成 **per-task** 文件（每任务独立路径）。"""
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    script = bin_dir / "ssh-keyscan"
    script.write_text("#!/bin/sh\necho 'fakehost ssh-ed25519 AAAAFINGERPRINT'\n", encoding="utf-8")
    script.chmod(0o755)
    monkeypatch.setenv("PATH", f"{bin_dir}:{os.environ['PATH']}")

    dest = tmp_path / "task-ws"
    kh = gw._known_hosts_file(dest, "fakehost")

    assert kh == dest.parent / ".dlc-ssh" / f"{dest.name}-known_hosts"
    assert "fakehost" in kh.read_text(encoding="utf-8")


def test_ssh_host_spec():
    """D1：SSH 形态 URL 提取 host[:port]；https/本地路径 → None（不触发 keyscan）。"""
    assert gw._ssh_host_spec("ssh://git@github.com/org/repo.git") == "github.com"
    assert gw._ssh_host_spec("ssh://git@gitlab.example.com:2222/org/repo.git") == "gitlab.example.com:2222"
    assert gw._ssh_host_spec("git@github.com:org/repo.git") == "github.com"
    assert gw._ssh_host_spec("https://github.com/org/repo.git") is None
    assert gw._ssh_host_spec("/tmp/local/repo") is None


def test_clone_passes_ssh_env_when_key_configured(tmp_path, monkeypatch):
    """D1：配置 ssh_key 后 clone 注入 GIT_SSH_COMMAND（本地路径 clone 不受影响，env 仅透传）。"""
    remote = _make_remote_repo(tmp_path)
    dest = tmp_path / "ws-ssh"
    key = tmp_path / "keys" / "team-a" / "id_rsa"
    key.parent.mkdir(parents=True)
    key.write_text("fake-key", encoding="utf-8")

    captured: dict = {}
    orig = gw._run_git

    def spy(args, cwd=None, check=True, timeout=gw._CMD_TIMEOUT_S, env=None):
        if args[0] == "clone":
            captured["env"] = env
        return orig(args, cwd=cwd, check=check, timeout=timeout, env=env)

    monkeypatch.setattr(gw, "_run_git", spy)

    clone_workspace(str(remote), None, dest, ssh_key=key)

    assert (dest / ".git").exists()
    assert captured["env"]["GIT_SSH_COMMAND"].startswith("ssh -i ")
    assert str(key) in captured["env"]["GIT_SSH_COMMAND"]


def test_clone_passes_known_hosts_file_to_env(tmp_path, monkeypatch):
    """D1：ssh_known_hosts 为既有文件 → clone env 追加 UserKnownHostsFile（指纹锁定）。"""
    remote = _make_remote_repo(tmp_path)
    dest = tmp_path / "ws-kh"
    key = tmp_path / "keys" / "team-a" / "id_rsa"
    key.parent.mkdir(parents=True)
    key.write_text("fake-key", encoding="utf-8")
    kh = tmp_path / "known_hosts"
    kh.write_text("example.com ssh-ed25519 AAAAFINGERPRINT\n", encoding="utf-8")

    captured: dict = {}
    orig = gw._run_git

    def spy(args, cwd=None, check=True, timeout=gw._CMD_TIMEOUT_S, env=None):
        if args[0] == "clone":
            captured["env"] = env
        return orig(args, cwd=cwd, check=check, timeout=timeout, env=env)

    monkeypatch.setattr(gw, "_run_git", spy)

    clone_workspace(str(remote), None, dest, ssh_key=key, ssh_known_hosts=str(kh))

    assert f"UserKnownHostsFile={kh}" in captured["env"]["GIT_SSH_COMMAND"]


def test_clone_missing_ssh_key_raises(tmp_path):
    """D1：key 配置了但文件不存在 → GitError（凭据不可用诚实失败，不静默裸 clone）。"""
    with pytest.raises(GitError, match="SSH key"):
        clone_workspace("/nonexistent/repo", None, tmp_path / "ws", ssh_key=tmp_path / "missing" / "id_rsa")


# ----------------------------------------------------------------------
# D2 commit 作者绑定负责人
# ----------------------------------------------------------------------


def test_commit_workspace_with_author(tmp_path):
    """D2：author=(name, email) → 本次提交作者 = 负责人（name + username@pkfare.com）。"""
    remote = _make_remote_repo(tmp_path)
    dest = tmp_path / "ws-author"
    clone_workspace(str(remote), None, dest)
    (dest / "out.py").write_text("print(1)\n", encoding="utf-8")

    assert commit_workspace(dest, "develop", author=("zhangweixin", "zhangweixin@pkfare.com")) is True
    assert _git(["log", "-1", "--pretty=%an"], dest) == "zhangweixin"
    assert _git(["log", "-1", "--pretty=%ae"], dest) == "zhangweixin@pkfare.com"


def test_commit_workspace_author_overrides_stale_local_config(tmp_path):
    """D2：author 无条件覆盖本地 user 配置（防续跑时上次任务遗留配置把提交记到别人头上）。"""
    remote = _make_remote_repo(tmp_path)
    dest = tmp_path / "ws-author2"
    clone_workspace(str(remote), None, dest)
    _git(["config", "user.name", "someone-else"], dest)
    _git(["config", "user.email", "someone-else@local"], dest)
    (dest / "out.py").write_text("print(1)\n", encoding="utf-8")

    assert commit_workspace(dest, "develop", author=("zhangweixin", "zhangweixin@pkfare.com")) is True
    assert _git(["log", "-1", "--pretty=%an"], dest) == "zhangweixin"
    assert _git(["log", "-1", "--pretty=%ae"], dest) == "zhangweixin@pkfare.com"


def test_commit_workspace_author_none_keeps_fallback(tmp_path, monkeypatch):
    """D2：author=None → 回退现有兜底（DLC AI Agent <dlc-agent@local>，行为不变）。

    隔离 HOME：避免本机全局 git 身份（user.name/user.email）泄漏进提交——兜底逻辑
    只在**无任何身份**时写本地配置，与既有行为一致。
    """
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.delenv("XDG_CONFIG_HOME", raising=False)
    remote = _make_remote_repo(tmp_path)
    dest = tmp_path / "ws-author3"
    clone_workspace(str(remote), None, dest)
    (dest / "out.py").write_text("print(1)\n", encoding="utf-8")

    assert commit_workspace(dest, "develop") is True
    assert _git(["log", "-1", "--pretty=%an"], dest) == "DLC AI Agent"
    assert _git(["log", "-1", "--pretty=%ae"], dest) == "dlc-agent@local"


def test_resolve_commit_author_from_env(monkeypatch):
    """D2：DLC_COMMIT_AUTHOR_NAME → (name, name@pkfare.com)。"""
    monkeypatch.setenv("DLC_COMMIT_AUTHOR_NAME", "zhangweixin")
    assert resolve_commit_author(_context()) == ("zhangweixin", "zhangweixin@pkfare.com")


def test_resolve_commit_author_from_context(monkeypatch):
    """D2：context.author（若 schema 有）优先 → (name, name@pkfare.com)。"""
    monkeypatch.setenv("DLC_COMMIT_AUTHOR_NAME", "env-author")
    ctx = SimpleNamespace(author="li-guohong", projectId="proj-x", documents=[])
    assert resolve_commit_author(ctx) == ("li-guohong", "li-guohong@pkfare.com")


def test_resolve_commit_author_none(monkeypatch):
    """D2：均未配置 → None（commit_workspace 回退兜底）。"""
    monkeypatch.delenv("DLC_COMMIT_AUTHOR_NAME", raising=False)
    assert resolve_commit_author(_context()) is None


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
    result = exe.execute(_context("develop"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert (ws / ".git").exists(), "写代码前应已 clone 仓库"
    assert _git(["rev-parse", "--abbrev-ref", "HEAD"], ws) == "feature/ai-dev"
    assert any(a.uri == "ai_output.py" for a in result.artifacts)
    # 产物已真实 commit 到分支
    assert _git(["log", "-1", "--pretty=%s"], ws) == "feat(develop): AI 产物"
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
    result = exe.execute(_context("requirement"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert not (ws / ".git").exists(), "readOnly 模式不 clone"
    assert not (ws / "README.md").exists(), "readOnly 模式工作区应为空（未 clone）"
    assert any(a.uri == "out.md" for a in result.artifacts)


def test_execute_clone_failure_folds_to_failed(tmp_path, monkeypatch):
    """clone 失败 → GitError → OpenHandsError → 契约 FAILED（不穿透路由）。"""
    monkeypatch.setenv("DLC_GIT_REPO", "/nonexistent/dlc-missing-repo")
    monkeypatch.setenv("DLC_GIT_BRANCH", "feature/ai-dev")

    exe = _executor(_happy_client(), tmp_path)
    result = exe.execute(_context("develop"), _config(), CONVERSATION_ID)

    assert result.status == Status1.FAILED
    assert "git clone" in (result.failure.reason or "")


def test_execute_ssh_auth_configured_does_not_break_clone(tmp_path, monkeypatch):
    """D1 接线：配置 DLC_SSH_KEY_DIR/DLC_TEAM_ID 后本地路径 clone 仍成功（env 注入不破坏非 SSH clone）。"""
    remote = _make_remote_repo(tmp_path)
    monkeypatch.setenv("DLC_GIT_REPO", str(remote))
    monkeypatch.setenv("DLC_GIT_BRANCH", "feature/ai-dev")
    key_dir = tmp_path / "keys"
    (key_dir / "team-a").mkdir(parents=True)
    (key_dir / "team-a" / "id_rsa").write_text("fake-key", encoding="utf-8")
    monkeypatch.setenv("DLC_SSH_KEY_DIR", str(key_dir))
    monkeypatch.setenv("DLC_TEAM_ID", "team-a")

    ws = tmp_path / "work" / CONVERSATION_ID
    exe = _executor(_happy_client(), tmp_path)
    result = exe.execute(_context("develop"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert (ws / ".git").exists(), "写代码前应已 clone 仓库"


def test_execute_clone_missing_ssh_key_folds_to_failed(tmp_path, monkeypatch):
    """D1：key 配置了但文件不存在 → clone 前抛 GitError → 契约 FAILED（诚实失败）。"""
    monkeypatch.setenv("DLC_GIT_REPO", str(tmp_path / "unused-repo"))
    monkeypatch.setenv("DLC_GIT_BRANCH", "feature/ai-dev")
    monkeypatch.setenv("DLC_SSH_KEY_DIR", str(tmp_path / "keys"))
    monkeypatch.setenv("DLC_TEAM_ID", "team-a")

    exe = _executor(_happy_client(), tmp_path)
    result = exe.execute(_context("develop"), _config(), CONVERSATION_ID)

    assert result.status == Status1.FAILED
    assert "SSH key" in (result.failure.reason or "")


def test_execute_commit_uses_author_from_env(tmp_path, monkeypatch):
    """D2 全链路：DLC_COMMIT_AUTHOR_NAME → 本次 git commit 作者 = 负责人（username@pkfare.com）。"""
    remote = _make_remote_repo(tmp_path)
    monkeypatch.setenv("DLC_GIT_REPO", str(remote))
    monkeypatch.setenv("DLC_GIT_BRANCH", "feature/ai-dev")
    monkeypatch.setenv("DLC_COMMIT_AUTHOR_NAME", "zhangweixin")

    ws = tmp_path / "work" / CONVERSATION_ID

    def _agent_writes_artifact():
        (ws / "ai_output.py").write_text("print('ai')\n", encoding="utf-8")

    exe = _executor(_happy_client(on_status_get=_agent_writes_artifact), tmp_path)
    result = exe.execute(_context("develop"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert _git(["log", "-1", "--pretty=%an"], ws) == "zhangweixin"
    assert _git(["log", "-1", "--pretty=%ae"], ws) == "zhangweixin@pkfare.com"


def test_execute_commit_author_fallback_default(tmp_path, monkeypatch):
    """D2 全链路：未配置作者 → 回退现有兜底（DLC AI Agent <dlc-agent@local>，行为不变）。

    隔离 HOME：避免本机全局 git 身份泄漏进提交（兜底只在无任何身份时写本地配置）。
    """
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.delenv("XDG_CONFIG_HOME", raising=False)
    remote = _make_remote_repo(tmp_path)
    monkeypatch.setenv("DLC_GIT_REPO", str(remote))
    monkeypatch.setenv("DLC_GIT_BRANCH", "feature/ai-dev")
    monkeypatch.delenv("DLC_COMMIT_AUTHOR_NAME", raising=False)

    ws = tmp_path / "work" / CONVERSATION_ID

    def _agent_writes_artifact():
        (ws / "ai_output.py").write_text("print('ai')\n", encoding="utf-8")

    exe = _executor(_happy_client(on_status_get=_agent_writes_artifact), tmp_path)
    result = exe.execute(_context("develop"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert _git(["log", "-1", "--pretty=%an"], ws) == "DLC AI Agent"
    assert _git(["log", "-1", "--pretty=%ae"], ws) == "dlc-agent@local"
