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
    code_push_branch,
    commit_workspace,
    ensure_code_branch,
    push_workspace,
    remote_has_branch,
    resolve_commit_author,
    resolve_git_ssh_env,
    resolve_repo_branch,
    resolve_ssh_auth,
    validate_repo_url,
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


def _make_bare_remote_repo(tmp_path: Path, name: str = "remote-bare") -> Path:
    """建一个**bare** 远端（可接受 push；git 产物模式 push 目标）。

    普通仓库推不上去（remote 拒绝更新 checked-out 分支），S2 git 产物模式用例
    一律用 bare remote 做 push 目标，语义与真实 GitLab（裸远端）一致。
    """
    src = _make_remote_repo(tmp_path, name=f"{name}-src")
    bare = tmp_path / name
    _git(["clone", "--bare", str(src), str(bare)], tmp_path)
    return bare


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
        traces_dir=tmp_path / "agent-traces",
        client=client,
        **kw,
    )


def test_execute_develop_git_ref_pushes_to_bare_remote(tmp_path, monkeypatch):
    """S2 git 产物模式全链路：写代码前 clone + 切 robot 子分支；agent 写完产物后
    commit → push 到远端；StageResult.artifacts=[] + gitRef（代码产物 = GitLab 分支引用）。"""
    remote = _make_bare_remote_repo(tmp_path)
    monkeypatch.setenv("DLC_GIT_REPO", str(remote))
    monkeypatch.delenv("DLC_GIT_BRANCH", raising=False)

    ws = tmp_path / "work" / CONVERSATION_ID
    expected_branch = code_push_branch("proj-x", "develop")

    def _agent_writes_artifact():
        (ws / "ai_output.py").write_text("print('ai')\n", encoding="utf-8")

    exe = _executor(_happy_client(on_status_get=_agent_writes_artifact), tmp_path)
    result = exe.execute(_context("develop"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert (ws / ".git").exists(), "写代码前应已 clone 仓库"
    assert _git(["rev-parse", "--abbrev-ref", "HEAD"], ws) == expected_branch
    # 产物形态 = gitRef，不再收集几百个文件 artifact
    assert result.artifacts == []
    assert result.gitRef is not None
    assert result.gitRef.repo == str(remote)
    assert result.gitRef.branch == expected_branch
    assert len(result.gitRef.commitSha) == 40
    # 代码已真实 commit + push（远端 bare 上有该分支，sha 与本地一致）
    assert _git(["log", "-1", "--pretty=%s"], ws) == "feat(develop): AI 产物"
    assert "ai_output.py" in _git(["ls-files"], ws).splitlines()
    remote_sha = _git(["rev-parse", f"refs/heads/{expected_branch}"], remote)
    assert remote_sha == result.gitRef.commitSha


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


def test_execute_ssh_auth_configured_does_not_break_git_ref_push(tmp_path, monkeypatch):
    """D1 接线：配置 DLC_SSH_KEY_DIR/DLC_TEAM_ID 后本地路径 clone+push 仍成功（GIT_SSH_COMMAND 注入不破坏本地仓库）。"""
    remote = _make_bare_remote_repo(tmp_path)
    monkeypatch.setenv("DLC_GIT_REPO", str(remote))
    monkeypatch.setenv("DLC_GIT_BRANCH", "main")
    key_dir = tmp_path / "keys"
    (key_dir / "team-a").mkdir(parents=True)
    (key_dir / "team-a" / "id_rsa").write_text("fake-key", encoding="utf-8")
    monkeypatch.setenv("DLC_SSH_KEY_DIR", str(key_dir))
    monkeypatch.setenv("DLC_TEAM_ID", "team-a")

    ws = tmp_path / "work" / CONVERSATION_ID

    def _agent_writes_artifact():
        (ws / "ai_output.py").write_text("print('ai')\n", encoding="utf-8")

    exe = _executor(_happy_client(on_status_get=_agent_writes_artifact), tmp_path)
    result = exe.execute(_context("develop"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert (ws / ".git").exists(), "写代码前应已 clone 仓库"
    assert result.gitRef is not None and result.gitRef.commitSha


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


def test_execute_git_ref_uses_author_from_env(tmp_path, monkeypatch):
    """D2 全链路（git 产物模式）：DLC_COMMIT_AUTHOR_NAME → commit 作者 = 负责人（username@pkfare.com）。"""
    remote = _make_bare_remote_repo(tmp_path)
    monkeypatch.setenv("DLC_GIT_REPO", str(remote))
    monkeypatch.setenv("DLC_GIT_BRANCH", "main")
    monkeypatch.setenv("DLC_COMMIT_AUTHOR_NAME", "zhangweixin")

    ws = tmp_path / "work" / CONVERSATION_ID

    def _agent_writes_artifact():
        (ws / "ai_output.py").write_text("print('ai')\n", encoding="utf-8")

    exe = _executor(_happy_client(on_status_get=_agent_writes_artifact), tmp_path)
    result = exe.execute(_context("develop"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert result.gitRef is not None
    assert _git(["log", "-1", "--pretty=%an"], ws) == "zhangweixin"
    assert _git(["log", "-1", "--pretty=%ae"], ws) == "zhangweixin@pkfare.com"


def test_execute_git_ref_author_fallback_default(tmp_path, monkeypatch):
    """D2 全链路（git 产物模式）：未配置作者 → 回退现有兜底（DLC AI Agent <dlc-agent@local>）。

    隔离 HOME：避免本机全局 git 身份泄漏进提交（兜底只在无任何身份时写本地配置）。
    """
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.delenv("XDG_CONFIG_HOME", raising=False)
    remote = _make_bare_remote_repo(tmp_path)
    monkeypatch.setenv("DLC_GIT_REPO", str(remote))
    monkeypatch.setenv("DLC_GIT_BRANCH", "main")
    monkeypatch.delenv("DLC_COMMIT_AUTHOR_NAME", raising=False)

    ws = tmp_path / "work" / CONVERSATION_ID

    def _agent_writes_artifact():
        (ws / "ai_output.py").write_text("print('ai')\n", encoding="utf-8")

    exe = _executor(_happy_client(on_status_get=_agent_writes_artifact), tmp_path)
    result = exe.execute(_context("develop"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert result.gitRef is not None
    assert _git(["log", "-1", "--pretty=%an"], ws) == "DLC AI Agent"
    assert _git(["log", "-1", "--pretty=%ae"], ws) == "dlc-agent@local"


# ----------------------------------------------------------------------
# S2 git 产物模式：子分支命名 / push / 跨实例续接 / 无变更 / 重试 / push 失败折叠
# ----------------------------------------------------------------------


def test_code_push_branch_naming():
    """D-B：robot 推送子分支 = dlc/{projectId}-{stageId}（安全字符，同 (project,stage) 稳定复用）。"""
    assert code_push_branch("proj-x", "develop") == "dlc/proj-x-develop"
    assert code_push_branch("req-2026-09", "develop") == "dlc/req-2026-09-develop"


def test_resolve_commit_author_author_name_override(monkeypatch):
    """D3：context.author（username）+ authorName（展示名）→ author.name=展示名, email=username@pkfare.com。"""
    monkeypatch.setenv("DLC_COMMIT_AUTHOR_NAME", "env-author")
    ctx = SimpleNamespace(author="li-guohong", authorName="李国鸿", projectId="proj-x", documents=[])
    assert resolve_commit_author(ctx) == ("李国鸿", "li-guohong@pkfare.com")


def test_push_workspace_creates_branch_on_bare_remote(tmp_path):
    """push_workspace：本地 commit 后 push 到 bare remote，回查 sha 与远端头一致。"""
    remote = _make_bare_remote_repo(tmp_path)
    dest = tmp_path / "ws"
    clone_workspace(str(remote), None, dest)
    ensure_code_branch(dest, "dlc/proj-x-develop")
    (dest / "hello.py").write_text("print(1)\n", encoding="utf-8")
    _git(["add", "-A"], dest)
    _git(["config", "user.name", "dev"], dest)
    _git(["config", "user.email", "dev@pkfare.com"], dest)
    _git(["commit", "-m", "feat"], dest)
    sha = push_workspace(dest, "dlc/proj-x-develop")
    assert sha == _git(["rev-parse", "HEAD"], dest)
    assert sha == _git(["rev-parse", "refs/heads/dlc/proj-x-develop"], remote)


def test_ensure_code_branch_resumes_existing_remote_branch(tmp_path):
    """跨实例续接：远端已有子分支时，全新工作区 clone 后 fetch 续接该分支（不丢历史）。"""
    remote = _make_bare_remote_repo(tmp_path)
    branch = "dlc/proj-x-develop"

    def _commit_file(dest: Path, name: str, content: str) -> str:
        (dest / name).write_text(content, encoding="utf-8")
        _git(["add", "-A"], dest)
        _git(["config", "user.name", "dev"], dest)
        _git(["config", "user.email", "dev@pkfare.com"], dest)
        _git(["commit", "-m", f"feat: {name}"], dest)
        return _git(["rev-parse", "HEAD"], dest)

    dest1 = tmp_path / "ws1"
    clone_workspace(str(remote), None, dest1)
    ensure_code_branch(dest1, branch)
    sha1 = _commit_file(dest1, "a.py", "a=1\n")
    assert push_workspace(dest1, branch) == sha1

    # 全新目录 → 应续接远端分支而非从基线重建
    dest2 = tmp_path / "ws2"
    clone_workspace(str(remote), None, dest2)
    ensure_code_branch(dest2, branch)
    assert _git(["rev-parse", "--abbrev-ref", "HEAD"], dest2) == branch
    assert (dest2 / "a.py").read_text() == "a=1\n", "远端历史应被续接"
    sha2 = _commit_file(dest2, "b.py", "b=2\n")
    assert push_workspace(dest2, branch) == sha2
    assert sha2 != sha1
    assert _git(["rev-parse", f"refs/heads/{branch}"], remote) == sha2


def test_execute_git_mode_no_changes_first_run_fails(tmp_path, monkeypatch):
    """D-C：首跑零代码变更（nothing to commit）→ FAILED code=GIT_NO_CHANGES retryable，不建空分支。"""
    remote = _make_bare_remote_repo(tmp_path)
    monkeypatch.setenv("DLC_GIT_REPO", str(remote))
    monkeypatch.delenv("DLC_GIT_BRANCH", raising=False)

    exe = _executor(_happy_client(), tmp_path)  # agent 不写任何文件
    result = exe.execute(_context("develop"), _config(), CONVERSATION_ID)

    assert result.status == Status1.FAILED
    assert result.failure.code == "GIT_NO_CHANGES"
    assert result.failure.retryable is True
    heads = _git(["for-each-ref", "--format=%(refname)", "refs/heads"], remote)
    assert "dlc/proj-x-develop" not in heads


def test_execute_git_mode_retry_appends_on_same_branch(tmp_path, monkeypatch):
    """retry 同 conversation：同一工作树同一子分支累积提交、push 快进，最终 gitRef 指向最后 sha。"""
    remote = _make_bare_remote_repo(tmp_path)
    monkeypatch.setenv("DLC_GIT_REPO", str(remote))
    ws = tmp_path / "work" / CONVERSATION_ID
    branch = code_push_branch("proj-x", "develop")

    def _writer(filename: str):
        def _fn():
            (ws / filename).write_text("print(1)\n", encoding="utf-8")
        return _fn

    exe = _executor(_happy_client(on_status_get=_writer("a.py")), tmp_path)
    r1 = exe.execute(_context("develop"), _config(), CONVERSATION_ID)
    assert r1.status == Status1.SUCCESS and r1.gitRef is not None

    exe2 = _executor(_happy_client(on_status_get=_writer("b.py")), tmp_path)
    r2 = exe2.execute(_context("develop"), _config(), CONVERSATION_ID)
    assert r2.status == Status1.SUCCESS and r2.gitRef is not None
    assert r2.gitRef.branch == branch
    assert r2.gitRef.commitSha != r1.gitRef.commitSha
    assert _git(["rev-parse", f"refs/heads/{branch}"], remote) == r2.gitRef.commitSha
    files = _git(["ls-tree", "-r", "--name-only", "HEAD"], ws).splitlines()
    assert "a.py" in files and "b.py" in files


def test_execute_git_mode_push_failure_folds_failed(tmp_path, monkeypatch):
    """D-D：push 失败（git 产物模式）→ 硬失败 code=GIT_PUSH_FAILED retryable（卡片 sha 不可伪造）。"""
    remote = _make_bare_remote_repo(tmp_path)
    monkeypatch.setenv("DLC_GIT_REPO", str(remote))
    ws = tmp_path / "work" / CONVERSATION_ID

    def _agent_writes_artifact():
        (ws / "a.py").write_text("a=1\n", encoding="utf-8")

    def _boom(*_args, **_kw):
        raise GitError("push 失败（模拟网络/远端被改动，非快进）")

    monkeypatch.setattr("app.http_agent_executor.push_workspace", _boom)
    exe = _executor(_happy_client(on_status_get=_agent_writes_artifact), tmp_path)
    result = exe.execute(_context("develop"), _config(), CONVERSATION_ID)

    assert result.status == Status1.FAILED
    assert result.failure.code == "GIT_PUSH_FAILED"
    assert result.failure.retryable is True


# ----------------------------------------------------------------------
# ADR-002（行动 9/13）：产码阶段集合 / 测试代码意图 / 独立测试仓 scope 参数化
# ----------------------------------------------------------------------


def test_configured_git_ref_stages_default(monkeypatch):
    """ADR-002：产码阶段集合缺省 = ("develop",)（行为不变；test-case 不在集合 → 不产码）。"""
    monkeypatch.delenv("DLC_GIT_REF_STAGES", raising=False)
    assert gw.configured_git_ref_stages() == ("develop",)
    assert gw.is_git_ref_stage("develop") is True
    assert gw.is_git_ref_stage("test-case") is False
    assert gw.is_git_ref_stage("requirement") is False


def test_configured_git_ref_stages_env_override(monkeypatch):
    """test-case 显式加入 DLC_GIT_REF_STAGES 后成为产码阶段候选；空值回退缺省。"""
    monkeypatch.setenv("DLC_GIT_REF_STAGES", "develop, test-case")
    assert gw.is_git_ref_stage("test-case") is True
    assert gw.is_git_ref_stage("develop") is True
    monkeypatch.setenv("DLC_GIT_REF_STAGES", "   ")
    assert gw.configured_git_ref_stages() == ("develop",)


def test_resolve_test_code_intent_default_none(monkeypatch):
    """意图缺省 = None（缺字段即 none：test-case 不产码不接 git，存量零破坏）。"""
    monkeypatch.delenv("DLC_TEST_CODE_INTENT", raising=False)
    assert gw.resolve_test_code_intent(_context("test-case")) is None


def test_resolve_test_code_intent_env(monkeypatch):
    monkeypatch.setenv("DLC_TEST_CODE_INTENT", "automation")
    assert gw.resolve_test_code_intent(_context("test-case")) == "automation"
    monkeypatch.setenv("DLC_TEST_CODE_INTENT", "none")
    assert gw.resolve_test_code_intent(_context("test-case")) == "none"
    monkeypatch.setenv("DLC_TEST_CODE_INTENT", "bogus")
    assert gw.resolve_test_code_intent(_context("test-case")) is None


def test_resolve_test_code_intent_context_preferred(monkeypatch):
    """context.testCodeIntent（StageContext 后续 schema 扩展携带时）优先于 env，兼容枚举/字符串。"""
    monkeypatch.setenv("DLC_TEST_CODE_INTENT", "none")
    ctx = SimpleNamespace(testCodeIntent="automation", projectId="p", documents=[])
    assert gw.resolve_test_code_intent(ctx) == "automation"
    # 枚举形态（value 属性，如 generated TestCodeIntent.AUTOMATION）
    ctx2 = SimpleNamespace(testCodeIntent=SimpleNamespace(value="automation"),
                           projectId="p", documents=[])
    assert gw.resolve_test_code_intent(ctx2) == "automation"


def test_resolve_repo_branch_product_scope_ignores_test_env(monkeypatch):
    """product scope（develop 等）不读 DLC_TEST_GIT_*（develop 行为不变）。"""
    monkeypatch.setenv("DLC_GIT_REPO", "https://example.com/product/repo.git")
    monkeypatch.setenv("DLC_GIT_BRANCH", "main")
    monkeypatch.setenv("DLC_TEST_GIT_REPO", "git@example.com:test-group/e2e.git")
    assert resolve_repo_branch(_context("develop")) == (
        "https://example.com/product/repo.git", "main"
    )


def test_resolve_repo_branch_test_scope_env_first(monkeypatch):
    """scope="test"（test-case 产码）env 优先：DLC_TEST_GIT_REPO/BRANCH → 独立测试仓。"""
    monkeypatch.setenv("DLC_GIT_REPO", "https://example.com/product/repo.git")
    monkeypatch.setenv("DLC_GIT_BRANCH", "main")
    monkeypatch.setenv("DLC_TEST_GIT_REPO", "git@example.com:test-group/e2e.git")
    monkeypatch.setenv("DLC_TEST_GIT_BRANCH", "main")
    assert resolve_repo_branch(_context("test-case"), scope=gw.GIT_SCOPE_TEST) == (
        "git@example.com:test-group/e2e.git", "main"
    )


def test_resolve_repo_branch_test_scope_falls_back_to_product(monkeypatch):
    """scope="test" 未配置 DLC_TEST_GIT_* → 缺省回退产品仓解析（零配置部署不破坏）。"""
    monkeypatch.delenv("DLC_TEST_GIT_REPO", raising=False)
    monkeypatch.delenv("DLC_TEST_GIT_BRANCH", raising=False)
    monkeypatch.setenv("DLC_GIT_REPO", "https://example.com/product/repo.git")
    monkeypatch.setenv("DLC_GIT_BRANCH", "dev")
    assert resolve_repo_branch(_context("test-case"), scope=gw.GIT_SCOPE_TEST) == (
        "https://example.com/product/repo.git", "dev"
    )


def test_resolve_ssh_auth_test_scope_second_key_dir(monkeypatch):
    """ADR-002 负面对价：scope="test" 读 DLC_TEST_SSH_KEY_DIR（第二组密钥），product 不变。"""
    monkeypatch.setenv("DLC_SSH_KEY_DIR", "/keys/product")
    monkeypatch.setenv("DLC_TEST_SSH_KEY_DIR", "/keys/test")
    monkeypatch.setenv("DLC_TEAM_ID", "team-a")
    assert resolve_ssh_auth(_context("test-case"), scope=gw.GIT_SCOPE_TEST) == (
        Path("/keys/test/team-a/id_rsa"), None
    )
    assert resolve_ssh_auth(_context("develop")) == (Path("/keys/product/team-a/id_rsa"), None)


def test_resolve_ssh_auth_test_scope_falls_back_to_product_key_dir(monkeypatch):
    """scope="test" 未配置 DLC_TEST_SSH_KEY_DIR → 回退 DLC_SSH_KEY_DIR（两仓共用 robot key）。"""
    monkeypatch.delenv("DLC_TEST_SSH_KEY_DIR", raising=False)
    monkeypatch.setenv("DLC_SSH_KEY_DIR", "/keys/product")
    monkeypatch.setenv("DLC_TEAM_ID", "team-a")
    assert resolve_ssh_auth(_context("test-case"), scope=gw.GIT_SCOPE_TEST) == (
        Path("/keys/product/team-a/id_rsa"), None
    )


def test_code_push_prefix_default_and_scope_env(monkeypatch):
    """分支前缀缺省 "dlc/"；product 可配置；test 独立前缀，未配置回退 product。"""
    monkeypatch.delenv("DLC_GIT_PUSH_PREFIX", raising=False)
    monkeypatch.delenv("DLC_TEST_GIT_PUSH_PREFIX", raising=False)
    assert gw.code_push_prefix() == "dlc/"
    assert gw.code_push_prefix(gw.GIT_SCOPE_TEST) == "dlc/"
    monkeypatch.setenv("DLC_GIT_PUSH_PREFIX", "qa/")
    monkeypatch.delenv("DLC_TEST_GIT_PUSH_PREFIX", raising=False)
    assert gw.code_push_prefix() == "qa/"
    assert gw.code_push_prefix(gw.GIT_SCOPE_TEST) == "qa/"  # test 回退 product
    monkeypatch.setenv("DLC_TEST_GIT_PUSH_PREFIX", "e2e/")
    assert gw.code_push_prefix(gw.GIT_SCOPE_TEST) == "e2e/"
    assert gw.code_push_prefix() == "qa/"


def test_code_push_prefix_rejects_illegal(monkeypatch):
    """前缀护栏：非「安全段 + /」形态拒绝（防分支注入/推任意分支）。"""
    monkeypatch.setenv("DLC_GIT_PUSH_PREFIX", "bad prefix/")
    with pytest.raises(GitError, match="前缀非法"):
        gw.code_push_prefix()


def test_code_push_branch_prefix_param(monkeypatch):
    """code_push_branch 前缀参数化：缺省 dlc/（行为不变），test 仓可走独立前缀。"""
    monkeypatch.delenv("DLC_GIT_PUSH_PREFIX", raising=False)
    monkeypatch.delenv("DLC_TEST_GIT_PUSH_PREFIX", raising=False)
    assert code_push_branch("proj-x", "test-case") == "dlc/proj-x-test-case"
    assert code_push_branch("proj-x", "test-case", prefix="e2e/") == "e2e/proj-x-test-case"


def test_push_workspace_accepts_custom_test_prefix(tmp_path, monkeypatch):
    """push 护栏动态化：DLC_TEST_GIT_PUSH_PREFIX 自定义前缀可通过；默认 dlc/ 分支仍被拒。"""
    monkeypatch.setenv("DLC_TEST_GIT_PUSH_PREFIX", "e2e/")
    remote = _make_bare_remote_repo(tmp_path)
    dest = tmp_path / "ws-prefix"
    clone_workspace(str(remote), None, dest)
    ensure_code_branch(dest, "e2e/proj-x-test-case")
    (dest / "a.py").write_text("a=1\n", encoding="utf-8")
    _git(["add", "-A"], dest)
    _git(["config", "user.name", "dev"], dest)
    _git(["config", "user.email", "dev@pkfare.com"], dest)
    _git(["commit", "-m", "feat"], dest)
    sha = push_workspace(dest, "e2e/proj-x-test-case")
    assert sha == _git(["rev-parse", "refs/heads/e2e/proj-x-test-case"], remote)
    # 未配置前缀（qa/）的分支仍被护栏拒绝（前缀动态化，非只认 dlc/ 也非放行任意前缀）
    with pytest.raises(GitError, match="分支名非法"):
        push_workspace(dest, "qa/proj-x-other")


def test_git_ref_mode_develop_default(tmp_path, monkeypatch):
    """_git_ref_mode 泛化：缺省集合仅 develop → develop True、test-case/其它阶段 False。"""
    monkeypatch.delenv("DLC_GIT_REF_STAGES", raising=False)
    monkeypatch.delenv("DLC_TEST_CODE_INTENT", raising=False)
    exe = _executor(_happy_client(), tmp_path)
    assert exe._git_ref_mode(_context("develop"), "git@host:g/r.git") is True
    assert exe._git_ref_mode(_context("develop"), None) is False
    assert exe._git_ref_mode(_context("requirement"), "git@host:g/r.git") is False
    assert exe._git_ref_mode(_context("test-case"), "git@host:g/r.git") is False


def test_git_ref_mode_test_case_needs_automation_intent(tmp_path, monkeypatch):
    """test-case 双闸：集合成员 + 意图 automation 才产码；意图缺省/none 不产码；develop 不受影响。"""
    monkeypatch.setenv("DLC_GIT_REF_STAGES", "develop,test-case")
    monkeypatch.delenv("DLC_TEST_CODE_INTENT", raising=False)
    exe = _executor(_happy_client(), tmp_path)
    assert exe._git_ref_mode(_context("test-case"), "git@host:g/r.git") is False
    monkeypatch.setenv("DLC_TEST_CODE_INTENT", "none")
    assert exe._git_ref_mode(_context("test-case"), "git@host:g/r.git") is False
    assert exe._git_ref_mode(_context("develop"), "git@host:g/r.git") is True  # develop 不受意图闸
    monkeypatch.setenv("DLC_TEST_CODE_INTENT", "automation")
    assert exe._git_ref_mode(_context("test-case"), "git@host:g/r.git") is True
    # 集合不含 test-case 时即使 automation 也不产码
    monkeypatch.setenv("DLC_GIT_REF_STAGES", "develop")
    assert exe._git_ref_mode(_context("test-case"), "git@host:g/r.git") is False


def test_git_scope_switches_on_test_case_automation(tmp_path, monkeypatch):
    """_git_scope：test-case + 集合 + automation → test（独立测试仓）；其余 → product。"""
    monkeypatch.delenv("DLC_GIT_REF_STAGES", raising=False)
    monkeypatch.delenv("DLC_TEST_CODE_INTENT", raising=False)
    exe = _executor(_happy_client(), tmp_path)
    assert exe._git_scope(_context("develop")) == gw.GIT_SCOPE_PRODUCT
    assert exe._git_scope(_context("test-case")) == gw.GIT_SCOPE_PRODUCT
    monkeypatch.setenv("DLC_GIT_REF_STAGES", "develop,test-case")
    monkeypatch.setenv("DLC_TEST_CODE_INTENT", "automation")
    assert exe._git_scope(_context("test-case")) == gw.GIT_SCOPE_TEST
    monkeypatch.setenv("DLC_TEST_CODE_INTENT", "none")
    assert exe._git_scope(_context("test-case")) == gw.GIT_SCOPE_PRODUCT


def test_execute_test_case_git_ref_pushes_to_separate_test_repo(tmp_path, monkeypatch):
    """ADR-002 全链路：test-case + 集合成员 + automation 意图 → clone/push **独立测试仓**
    （DLC_TEST_GIT_*），产物形态 gitRef，产品仓零写入。"""
    product_remote = _make_bare_remote_repo(tmp_path, name="product-bare")
    test_remote = _make_bare_remote_repo(tmp_path, name="test-bare")
    monkeypatch.setenv("DLC_GIT_REPO", str(product_remote))
    monkeypatch.delenv("DLC_GIT_BRANCH", raising=False)
    monkeypatch.setenv("DLC_TEST_GIT_REPO", str(test_remote))
    monkeypatch.setenv("DLC_TEST_GIT_BRANCH", "main")
    monkeypatch.setenv("DLC_GIT_REF_STAGES", "develop,test-case")
    monkeypatch.setenv("DLC_TEST_CODE_INTENT", "automation")

    ws = tmp_path / "work" / CONVERSATION_ID
    expected_branch = code_push_branch(
        "proj-x", "test-case", prefix=gw.code_push_prefix(gw.GIT_SCOPE_TEST)
    )

    def _agent_writes_test_code():
        (ws / "test_e2e.py").write_text(
            "def test_e2e():\n    assert True\n", encoding="utf-8"
        )

    exe = _executor(_happy_client(on_status_get=_agent_writes_test_code), tmp_path)
    result = exe.execute(_context("test-case"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert (ws / ".git").exists(), "写测试代码前应已 clone 独立测试仓"
    assert _git(["rev-parse", "--abbrev-ref", "HEAD"], ws) == expected_branch
    assert result.artifacts == []
    assert result.gitRef is not None
    assert result.gitRef.repo == str(test_remote), "gitRef 应指向独立测试仓而非产品仓"
    assert result.gitRef.branch == expected_branch
    assert _git(["log", "-1", "--pretty=%s"], ws) == "feat(test-case): AI 产物"
    assert _git(["rev-parse", f"refs/heads/{expected_branch}"], test_remote) == result.gitRef.commitSha
    # 产品仓未被写入任何 dlc/test-case 子分支
    assert not any("test-case" in r for r in _git(
        ["for-each-ref", "--format=%(refname)", "refs/heads"], product_remote
    ).splitlines())


def test_execute_test_case_git_no_changes_message_dynamic(tmp_path, monkeypatch):
    """GIT_NO_CHANGES 文案按阶段动态：test-case 产码但零变更 → 「test-case 阶段无任何代码变更」。"""
    monkeypatch.setenv("DLC_TEST_GIT_REPO", str(_make_bare_remote_repo(tmp_path, name="tc-bare")))
    monkeypatch.delenv("DLC_GIT_BRANCH", raising=False)
    monkeypatch.setenv("DLC_GIT_REF_STAGES", "develop,test-case")
    monkeypatch.setenv("DLC_TEST_CODE_INTENT", "automation")

    exe = _executor(_happy_client(), tmp_path)  # agent 不写任何文件
    result = exe.execute(_context("test-case"), _config(), CONVERSATION_ID)

    assert result.status == Status1.FAILED
    assert result.failure.code == "GIT_NO_CHANGES"
    assert result.failure.retryable is True
    assert "test-case 阶段无任何代码变更" in (result.failure.reason or "")


def test_execute_test_case_missing_test_repo_hints_on_demand_creation(tmp_path, monkeypatch):
    """ADR-002 D4 按需建仓挂点：scope=test 且测试仓不存在 → clone 失败折叠 FAILED 且
    折叠文案带「按需建仓」指引（真实建仓 API 平台侧接入前的最小承载）。"""
    monkeypatch.setenv("DLC_TEST_GIT_REPO", str(tmp_path / "not-created-test-repo"))
    monkeypatch.setenv("DLC_TEST_GIT_BRANCH", "main")
    monkeypatch.setenv("DLC_GIT_REF_STAGES", "develop,test-case")
    monkeypatch.setenv("DLC_TEST_CODE_INTENT", "automation")

    exe = _executor(_happy_client(), tmp_path)
    result = exe.execute(_context("test-case"), _config(), CONVERSATION_ID)

    assert result.status == Status1.FAILED
    reason = result.failure.reason or ""
    assert "git clone" in reason
    assert "按需建仓" in reason
    assert "DLC_TEST_GIT_REPO" in reason


def test_execute_test_case_without_automation_intent_keeps_file_artifacts(tmp_path, monkeypatch):
    """意图缺省 none（即使 test-case 已在集合 + 配置 repo）→ 不接 git：scope=product，
    clone 产品仓、产物走文件 ArtifactRef（gitRef=None，存量零破坏）。"""
    product_remote = _make_remote_repo(tmp_path)
    monkeypatch.setenv("DLC_GIT_REPO", str(product_remote))
    monkeypatch.setenv("DLC_GIT_BRANCH", "main")
    monkeypatch.setenv("DLC_GIT_REF_STAGES", "develop,test-case")
    monkeypatch.delenv("DLC_TEST_CODE_INTENT", raising=False)

    ws = tmp_path / "work" / CONVERSATION_ID

    def _agent_writes_artifact():
        (ws / "test_cases.md").write_text("# cases\n", encoding="utf-8")

    exe = _executor(_happy_client(on_status_get=_agent_writes_artifact), tmp_path)
    result = exe.execute(_context("test-case"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert result.gitRef is None
    assert any(a.uri == "test_cases.md" for a in result.artifacts)
    assert _git(["rev-parse", "--abbrev-ref", "HEAD"], ws) == "main", "未切 git 产物子分支"


# ----------------------------------------------------------------------
# S 防护批次1：A1 关 hooks / A3 env 黑名单 / A2 URL·origin·ref 护栏
# ----------------------------------------------------------------------


def test_run_git_does_not_execute_workspace_hooks(tmp_path):
    """A1：workspace `.git/hooks` 里的钩子不得在 sidecar 自己的 commit 时执行。"""
    remote = _make_remote_repo(tmp_path)
    dest = tmp_path / "ws"
    clone_workspace(str(remote), None, dest)
    hook = dest / ".git" / "hooks" / "pre-commit"
    hook.write_text("#!/bin/sh\necho HOOK_RAN > \"$PWD/hook_ran.txt\"\n", encoding="utf-8")
    hook.chmod(0o755)
    (dest / "a.py").write_text("a=1\n", encoding="utf-8")
    commit_workspace(dest, "develop", author=("dev", "dev@pkfare.com"))
    assert not (dest / "hook_ran.txt").exists(), "sidecar 自己 commit 不应执行 workspace 钩子"


def test_sanitized_env_strips_secrets_keeps_path(monkeypatch):
    """A3：敏感键剥离、PATH / GIT_SSH_COMMAND 保留。"""
    monkeypatch.setenv("DLC_LLM_API_KEY", "sk-123")
    monkeypatch.setenv("DLC_SESSION_SECRET", "s3cret")
    monkeypatch.setenv("DATABASE_URL", "postgresql://u:p@h/db")
    monkeypatch.setenv("PATH", "/usr/bin")
    env = gw.sanitized_env({"GIT_SSH_COMMAND": "ssh -i /k"})
    assert "DLC_LLM_API_KEY" not in env and "DLC_SESSION_SECRET" not in env
    assert "DATABASE_URL" not in env
    assert env["PATH"] == "/usr/bin"
    assert env["GIT_SSH_COMMAND"] == "ssh -i /k"


def test_validate_repo_url_rejects_embedded_credentials(monkeypatch):
    """A2：内嵌凭据（token@ / user:pass@）拒绝；标准 git@ 放行。"""
    monkeypatch.delenv("DLC_GIT_ALLOWED_HOSTS", raising=False)
    with pytest.raises(GitError):
        validate_repo_url("https://oauth2:token@git.io.pkfare.com/g/r.git")
    with pytest.raises(GitError):
        validate_repo_url("https://token@git.io.pkfare.com/g/r.git")
    validate_repo_url("ssh://git@git.io.pkfare.com/g/r.git")
    validate_repo_url("git@git.io.pkfare.com:g/r.git")


def test_validate_repo_url_allowlist(monkeypatch):
    """A2：DLC_GIT_ALLOWED_HOSTS 白名单模式下只允许列出的 host；本地路径无 host → 拒绝。"""
    monkeypatch.setenv("DLC_GIT_ALLOWED_HOSTS", "git.io.pkfare.com")
    validate_repo_url("git@git.io.pkfare.com:g/r.git")
    with pytest.raises(GitError):
        validate_repo_url("git@evil.com:g/r.git")
    with pytest.raises(GitError):
        validate_repo_url("/local/path/repo")


def test_code_push_branch_rejects_illegal_chars():
    """A2：分支名注入防护——projectId/stageId 非法字符拒绝。"""
    with pytest.raises(GitError):
        code_push_branch("proj/x", "develop")
    with pytest.raises(GitError):
        code_push_branch("proj-x", "deve lop")


def test_push_workspace_rejects_origin_tampering(tmp_path):
    """A2：remote.origin.url 被改道 → 拒绝 push。"""
    remote = _make_bare_remote_repo(tmp_path)
    dest = tmp_path / "ws"
    clone_workspace(str(remote), None, dest)
    ensure_code_branch(dest, "dlc/proj-x-develop")
    (dest / "a.py").write_text("a=1\n", encoding="utf-8")
    _git(["add", "-A"], dest)
    _git(["config", "user.name", "dev"], dest)
    _git(["config", "user.email", "dev@pkfare.com"], dest)
    _git(["commit", "-m", "feat"], dest)
    _git(["remote", "set-url", "origin", "git@evil.com:other/repo.git"], dest)
    with pytest.raises(GitError) as ei:
        push_workspace(dest, "dlc/proj-x-develop", repo=str(remote))
    assert "被篡改" in str(ei.value)


def test_push_workspace_rejects_non_dlc_branch(tmp_path):
    """A2：拒绝 push 非 dlc/ 分支。"""
    remote = _make_bare_remote_repo(tmp_path)
    dest = tmp_path / "ws"
    clone_workspace(str(remote), None, dest)
    with pytest.raises(GitError) as ei:
        push_workspace(dest, "main")
    assert "分支名非法" in str(ei.value)
