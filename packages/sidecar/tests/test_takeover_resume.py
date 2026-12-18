"""ADR-016 P1b：侧车感知 epoch 与「已完成清单」（接管冷启动）。

覆盖：
- run_registry：`epochs[]` 按 epoch 累积、同 epoch 重复登记不增条；`manifest` 来自文件系统实测；
- 执行器：epoch>0 时 prompt 注入「接管续做（ADR-016）」段 + 实测清单，workspace 不清场；
  同一 run 目录跨 epoch 复用，文件仍在；
- git：commit 带 `DLC-Run-Id` trailer，`find_run_commits` 按 runId 查到；
  上一代 commit 后、push 前崩溃 → 接管代补推（不误报 GIT_NO_CHANGES）。
"""
from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from app import run_registry as rr
from app._contracts import StageConfig, StageContext, Status1
from app.git_workspace import (
    commit_workspace,
    find_run_commits,
    code_push_branch,
)
from app.openhands_executor import OpenHandsExecutor

TRACE_ID = "0123456789abcdef0123456789abcdef"
CONVERSATION_ID = "00000000-0000-0000-0000-000000000000"
RUN_ID = "a" * 32


# --------------------------------------------------------------------------
# run_registry：epochs[] + manifest
# --------------------------------------------------------------------------


def test_register_run_appends_epochs_and_dedupes_same_epoch(tmp_path):
    rr.register_run(
        tmp_path, run_id="r1", project_id="p", stage_id="develop",
        conversation_id="c1", attempt=1, epoch=0, executor="openhands",
    )
    rr.register_run(
        tmp_path, run_id="r1", project_id="p", stage_id="develop",
        conversation_id="c1", attempt=1, epoch=1, executor="openhands",
    )
    # 同 epoch 重试：覆盖该条而不是追加
    rr.register_run(
        tmp_path, run_id="r1", project_id="p", stage_id="develop",
        conversation_id="c1", attempt=1, epoch=1, executor="openhands",
    )
    entry = rr.read_run(tmp_path, "r1")
    assert [e["epoch"] for e in entry["epochs"]] == [0, 1]
    assert entry["epochs"][0]["executor"] == "openhands"


def test_snapshot_manifest_is_filesystem_measured(tmp_path):
    (tmp_path / "docs").mkdir()
    (tmp_path / "docs" / "design.md").write_text("abc", encoding="utf-8")
    (tmp_path / "note.txt").write_text("hello", encoding="utf-8")
    # 噪声目录不进清单
    (tmp_path / ".git").mkdir()
    (tmp_path / ".git" / "HEAD").write_text("ref", encoding="utf-8")
    (tmp_path / "node_modules").mkdir()
    (tmp_path / "node_modules" / "x.js").write_text("x", encoding="utf-8")

    files = rr.snapshot_manifest(tmp_path)
    paths = [f["path"] for f in files]
    assert paths == ["docs/design.md", "note.txt"]
    assert files[0]["size"] == 3
    assert files[0]["mtime"]


def test_record_manifest_merges_with_existing_entry(tmp_path):
    rr.register_run(tmp_path, run_id="r1", project_id="p", stage_id="develop", epoch=1)
    rr.record_manifest(tmp_path, "r1", [{"path": "a.txt", "size": 1, "mtime": "x"}], epoch=1)
    entry = rr.read_run(tmp_path, "r1")
    assert entry["manifest"]["epoch"] == 1
    assert entry["manifest"]["files"][0]["path"] == "a.txt"
    assert len(entry["epochs"]) == 1


def test_format_manifest_block_states_measured_and_epoch():
    block = rr.format_manifest_block(
        [{"path": "docs/a.md", "size": 12, "mtime": "2026-01-01T00:00:00+00:00"}], epoch=2
    )
    assert "第 2 代执行体" in block
    assert "文件系统实测" in block
    assert "docs/a.md" in block


# --------------------------------------------------------------------------
# 执行器：接管代 prompt + 不清现场
# --------------------------------------------------------------------------


class _FakeResponse:
    def __init__(self, status_code: int, json_data: dict | None = None):
        self.status_code = status_code
        self._json_data = json_data or {}
        self.text = json.dumps(self._json_data)

    def json(self):
        return self._json_data


class _CaptureClient:
    """记录 POST /api/conversations 的请求体，用于断言 prompt。"""

    def __init__(self):
        self.created: list[dict] = []

    def request(self, method, url, **kwargs):
        if method == "POST" and url.endswith("/api/conversations"):
            self.created.append(kwargs.get("json") or {})
            return _FakeResponse(201, {"conversation_id": CONVERSATION_ID})
        if method == "POST" and url.endswith("/run"):
            return _FakeResponse(200, {})
        if method == "GET":
            return _FakeResponse(200, {"execution_status": "finished"})
        return _FakeResponse(500, {"detail": f"no handler {method} {url}"})


def _ctx(epoch: int = 0, run_id: str | None = RUN_ID) -> StageContext:
    kw = {}
    if run_id is not None:
        kw["runId"] = run_id
    return StageContext(
        projectId="proj-x", stageId="develop", stageInputs=[], goalRef="GR-1",
        traceId=TRACE_ID, attempt=1, epoch=epoch, **kw,
    )


def _config() -> StageConfig:
    return StageConfig(templateRef={"id": "tpl", "version": "v1.0.0"}, gates=[])


def _executor(tmp_path: Path, client) -> OpenHandsExecutor:
    return OpenHandsExecutor(
        agent_server_base="http://oh:8080",
        session_api_key="test-key",
        llm_api_key="test-llm-key",
        workspace_base=tmp_path / "work",
        traces_dir=tmp_path / "traces",
        client=client,
    )


def test_epoch0_prompt_has_no_takeover_block(tmp_path, monkeypatch):
    monkeypatch.delenv("DLC_GIT_REPO", raising=False)
    client = _CaptureClient()
    result = _executor(tmp_path, client).execute(_ctx(epoch=0), _config(), CONVERSATION_ID)
    assert result.status == Status1.SUCCESS
    prompt = client.created[0]["initial_message"]["content"][0]["text"]
    assert "【接管续做（ADR-016）】" not in prompt


def test_epoch1_injects_measured_manifest_and_keeps_workspace(tmp_path, monkeypatch):
    monkeypatch.delenv("DLC_GIT_REPO", raising=False)
    ws = tmp_path / "work" / RUN_ID
    ws.mkdir(parents=True)
    (ws / "docs").mkdir()
    (ws / "docs" / "half.md").write_text("半成品", encoding="utf-8")

    client = _CaptureClient()
    ex = _executor(tmp_path, client)
    # 先登记第 0 代，再跑第 1 代（模拟接管）
    ex.execute(_ctx(epoch=0), _config(), CONVERSATION_ID)
    result = ex.execute(_ctx(epoch=1), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    prompt = client.created[-1]["initial_message"]["content"][0]["text"]
    assert "【接管续做（ADR-016）】" in prompt
    assert "第 1 代执行体" in prompt
    assert "docs/half.md" in prompt
    # 现场未被清空（接管不清场）
    assert (ws / "docs" / "half.md").read_text(encoding="utf-8") == "半成品"

    entry = rr.read_run(tmp_path / "work", RUN_ID)
    assert [e["epoch"] for e in entry["epochs"]] == [0, 1]
    assert entry["manifest"]["files"][0]["path"] == "docs/half.md"


def test_epoch1_resume_keeps_dirty_workspace_untouched(tmp_path):
    """接管代不重新 clone/checkout：目录里已有内容（哪怕没 .git）原地保留。"""
    ws = tmp_path / "work" / RUN_ID
    ws.mkdir(parents=True)
    (ws / "partial.txt").write_text("keep", encoding="utf-8")

    ex = OpenHandsExecutor.__new__(OpenHandsExecutor)
    ex.workspace_base = tmp_path / "work"
    ex.read_only = False
    ex.sandbox_root = tmp_path / "sandbox"

    d = ex._ensure_workspace("p", CONVERSATION_ID, run_id=RUN_ID, resume=True)
    assert d == ws
    assert (ws / "partial.txt").read_text(encoding="utf-8") == "keep"


# --------------------------------------------------------------------------
# git：DLC-Run-Id trailer 与接管补推
# --------------------------------------------------------------------------


pytestmark_git = pytest.mark.skipif(
    shutil.which("git") is None, reason="git 未安装"
)


def _git(args: list[str], cwd: Path) -> str:
    proc = subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True)
    assert proc.returncode == 0, f"git {' '.join(args)} 失败: {proc.stderr}"
    return proc.stdout.strip()


def _init_repo(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)
    _git(["init"], path)
    _git(["config", "user.name", "test"], path)
    _git(["config", "user.email", "test@example.com"], path)
    (path / "README.md").write_text("# repo\n", encoding="utf-8")
    _git(["add", "-A"], path)
    _git(["commit", "-m", "init"], path)


@pytestmark_git
def test_commit_writes_run_trailer_and_find_run_commits(tmp_path):
    repo = tmp_path / "repo"
    _init_repo(repo)
    (repo / "a.txt").write_text("a", encoding="utf-8")
    assert commit_workspace(repo, "develop", run_id=RUN_ID) is True
    log = _git(["log", "-1", "--pretty=%B"], repo)
    assert f"DLC-Run-Id: {RUN_ID}" in log
    assert len(find_run_commits(repo, RUN_ID)) == 1
    assert find_run_commits(repo, "b" * 32) == []
    # 同名 run 再无新变更 → nothing to commit，不重复制造提交
    assert commit_workspace(repo, "develop", run_id=RUN_ID) is False
    assert len(find_run_commits(repo, RUN_ID)) == 1


@pytestmark_git
def test_takeover_after_commit_before_push_backfills_push(tmp_path, monkeypatch):
    """第 0 代 commit 后、push 前崩溃；第 1 代接管无新改动 → 补推 HEAD 而非 GIT_NO_CHANGES。"""
    src = tmp_path / "src"
    _init_repo(src)
    bare = tmp_path / "bare.git"
    _git(["clone", "--bare", str(src), str(bare)], tmp_path)
    monkeypatch.setenv("DLC_GIT_REPO", str(bare))
    monkeypatch.delenv("DLC_GIT_BRANCH", raising=False)

    # 模拟上一代：手上有 clone 出来的 run 工作区 + 一个已 commit 但未 push 的 run 提交
    ws = tmp_path / "work" / RUN_ID
    ws.parent.mkdir(parents=True)
    _git(["clone", str(bare), str(ws)], tmp_path)
    _git(["config", "user.name", "test"], ws)
    _git(["config", "user.email", "test@example.com"], ws)
    branch = code_push_branch("proj-x", "develop")
    _git(["switch", "-c", branch], ws)
    (ws / "ai.py").write_text("print(1)\n", encoding="utf-8")
    assert commit_workspace(ws, "develop", run_id=RUN_ID) is True

    client = _CaptureClient()
    ex = _executor(tmp_path, client)
    result = ex.execute(_ctx(epoch=1), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS, result.failure
    assert result.gitRef is not None
    remote_sha = _git(["rev-parse", f"refs/heads/{branch}"], bare)
    assert remote_sha == result.gitRef.commitSha
    # 没有产生新提交：仍是上一代那一笔
    assert len(find_run_commits(ws, RUN_ID)) == 1