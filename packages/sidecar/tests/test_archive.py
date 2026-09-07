"""缺口⑮ 文档阶段 = 整理归档测试（doc 阶段不产出文档，只整理归档并提交）。

分层：
- ``_STAGE_TASKS['document']``：doc 阶段任务 = 归档整理（非「编写阶段文档」）
- ``OpenHandsExecutor._build_prompt``：doc 阶段注入「归档要求」（archive/ + ARCHIVE.md、
  不改动/删除上游文档、代码不归档）；非 doc 阶段不注入
- OpenHandsExecutor.execute 全链路：mock 上游产物文档 → doc 阶段 agent 整理归档清单
  （archive/ARCHIVE.md）→ 归档文件作为 doc 阶段产物收集（Type.DOC）
- ``commit_workspace`` message 定制：doc 阶段归档提交 message 为
  ``docs(archive): 阶段文档归档``（复用 add -A / commit 逻辑，仅 message 不同）

git 相关用例（commit message）无 git 环境时整模块跳过（skip 并说明：git 未安装）。
"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from app._contracts import StageConfig, StageContext, Status1, Type
from app.git_workspace import clone_workspace, commit_workspace
from app.openhands_executor import _ARCHIVE_COMMIT_MSG, _STAGE_TASKS, OpenHandsExecutor

TRACE_ID = "0123456789abcdef0123456789abcdef"
CONVERSATION_ID = "00000000-0000-0000-0000-000000000000"

_GIT_SKIP = pytest.mark.skipif(
    shutil.which("git") is None,
    reason="git 未安装（git 集成测试需要系统 git，subprocess 调 git）",
)


def _context(stage: str = "document", **kw) -> StageContext:
    inputs = kw.pop("stageInputs", [])  # 允许测试覆盖 stageInputs（上游产物列表）
    return StageContext(
        projectId="proj-x", stageId=stage, stageInputs=inputs, goalRef="GR-1",
        traceId=TRACE_ID, **kw,
    )


def _config() -> StageConfig:
    return StageConfig(templateRef={"id": "tpl", "version": "v1.0.0"}, gates=[])


def _executor(client=None, tmp_path=None, **kw) -> OpenHandsExecutor:
    workspace_base = (
        (tmp_path / "work") if tmp_path is not None else Path("/tmp/dlc-test-work")
    )
    return OpenHandsExecutor(
        agent_server_base="http://oh:8080",
        session_api_key="test-key",
        llm_api_key="test-llm-key",
        workspace_base=workspace_base,
        traces_dir=(tmp_path / "agent-traces") if tmp_path is not None else None,
        client=client,
        **kw,
    )


# ----------------------------------------------------------------------
# doc 阶段任务 = 归档整理（非「编写阶段文档」）
# ----------------------------------------------------------------------


def test_doc_stage_task_is_archive():
    task = _STAGE_TASKS["document"]
    assert "归档" in task
    assert "整理" in task
    assert "编写" not in task  # 文档阶段不是产出文档
    assert "准备" in task and "需求" in task and "架构" in task
    assert "用例" in task and "验收报告" in task  # 归档对象覆盖前置阶段产物文档
    assert "代码不归档" in task  # 代码已在 dev 阶段提交 git


# ----------------------------------------------------------------------
# doc 阶段 prompt 注入「归档要求」；非 doc 阶段不注入
# ----------------------------------------------------------------------


def test_doc_prompt_contains_archive_requirements():
    exe = _executor()
    prompt = exe._build_prompt(_context("document"))

    assert "【归档要求（缺口⑮）】" in prompt
    assert "整理归档" in prompt
    assert "archive/" in prompt
    assert "ARCHIVE.md" in prompt
    assert "不得改动或删除上游文档原件" in prompt
    assert "代码不归档" in prompt


def test_doc_prompt_lists_archivable_stage_docs():
    exe = _executor()
    prompt = exe._build_prompt(_context("document"))

    # 归档对象 = 准备/需求/架构设计/用例/验收报告（前置阶段产物文档）
    for name in ("准备", "需求", "架构/设计", "用例", "验收报告"):
        assert name in prompt


def test_non_doc_prompt_has_no_archive_requirements():
    exe = _executor()
    prompt = exe._build_prompt(_context("requirement"))

    assert "【归档要求" not in prompt
    assert "ARCHIVE.md" not in prompt


def test_doc_prompt_with_stage_inputs_keeps_upstream_section():
    """doc 阶段 prompt 在上游产物列表基础上注入归档要求（上游产物段仍在）。"""
    upstream = [
        {"artifactId": "a1", "type": "req-doc", "stage": "requirement", "version": "v1",
         "uri": "requirements.md", "checksum": "0" * 64, "producedBy": "x",
         "metaHeader": {"type": "doc", "stage": "requirement", "generated_at": "2026-01-01T00:00:00Z",
                        "contractVersion": "0.1.0", "based_on": {}}},
    ]
    exe = _executor()
    prompt = exe._build_prompt(_context("document", stageInputs=upstream))

    assert "【上游产物】" in prompt
    assert "requirement@v1" in prompt
    assert "【归档要求（缺口⑮）】" in prompt


# ----------------------------------------------------------------------
# OpenHandsExecutor.execute 全链路：归档产物收集（mock 上游产物 → archive 清单）
# ----------------------------------------------------------------------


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


def test_execute_doc_collects_archive_manifest(tmp_path, monkeypatch):
    """doc 阶段全链路：mock 上游产物文档 + agent 整理归档清单 → 归档文件作为 doc 阶段产物收集。"""
    monkeypatch.delenv("DLC_GIT_REPO", raising=False)
    monkeypatch.delenv("DLC_GIT_BRANCH", raising=False)
    ws = tmp_path / "work" / CONVERSATION_ID

    def _agent_archives():
        # mock 上游产物文档（准备/需求/架构/用例/验收报告）已在 workspace
        for name in ("backlog.md", "requirements.md", "arch.md", "test_cases.md", "acceptance_report.md"):
            (ws / name).write_text(f"# {name}\n", encoding="utf-8")
        # doc 阶段 agent：整理归档清单（archive/ 目录 + ARCHIVE.md）
        archive_dir = ws / "archive"
        archive_dir.mkdir(parents=True, exist_ok=True)
        (archive_dir / "ARCHIVE.md").write_text(
            "# 归档清单\n\n"
            "- backlog.md（准备/范围界定）\n"
            "- requirements.md（需求）\n"
            "- arch.md（架构/设计）\n"
            "- test_cases.md（用例）\n"
            "- acceptance_report.md（验收报告）\n",
            encoding="utf-8",
        )

    exe = _executor(_happy_client(on_status_get=_agent_archives), tmp_path)
    result = exe.execute(_context("document"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    uris = {a.uri for a in result.artifacts}
    assert "archive/ARCHIVE.md" in uris, "归档清单应作为 doc 阶段产物收集"
    # 上游产物文档与归档清单同批收集，且 doc 阶段产物类型均为 DOC（代码不在此阶段）
    assert uris >= {"backlog.md", "requirements.md", "arch.md", "test_cases.md", "acceptance_report.md"}
    assert all(a.type == Type.DOC for a in result.artifacts)


# ----------------------------------------------------------------------
# commit message 定制：doc 阶段归档提交 docs(archive)
# ----------------------------------------------------------------------


@_GIT_SKIP
def test_commit_workspace_archive_message(tmp_path):
    """commit_workspace 支持定制 message：docs(archive): 阶段文档归档。"""
    remote = tmp_path / "remote-repo"
    remote.mkdir()
    for args in (
        ["init"], ["config", "user.name", "test"], ["config", "user.email", "test@example.com"],
    ):
        subprocess.run(["git", *args], cwd=remote, capture_output=True, text=True, check=True)
    (remote / "README.md").write_text("# demo repo\n", encoding="utf-8")
    subprocess.run(["git", "add", "-A"], cwd=remote, capture_output=True, text=True, check=True)
    subprocess.run(["git", "commit", "-m", "init"], cwd=remote, capture_output=True, text=True, check=True)

    dest = tmp_path / "ws"
    clone_workspace(str(remote), None, dest)
    (dest / "archive").mkdir()
    (dest / "archive" / "ARCHIVE.md").write_text("# 归档清单\n", encoding="utf-8")

    assert commit_workspace(dest, "document", message=_ARCHIVE_COMMIT_MSG) is True
    log = subprocess.run(
        ["git", "-C", str(dest), "log", "-1", "--pretty=%s"],
        capture_output=True, text=True, check=True,
    ).stdout.strip()
    assert log == "docs(archive): 阶段文档归档"
    assert "archive/ARCHIVE.md" in subprocess.run(
        ["git", "-C", str(dest), "ls-files"], capture_output=True, text=True, check=True
    ).stdout.splitlines()


@_GIT_SKIP
def test_commit_workspace_default_message_unchanged(tmp_path):
    """message 缺省仍为 feat({stageId}): AI 产物（既有行为不变）。"""
    remote = tmp_path / "remote-repo"
    remote.mkdir()
    for args in (
        ["init"], ["config", "user.name", "test"], ["config", "user.email", "test@example.com"],
    ):
        subprocess.run(["git", *args], cwd=remote, capture_output=True, text=True, check=True)
    (remote / "README.md").write_text("# demo repo\n", encoding="utf-8")
    subprocess.run(["git", "add", "-A"], cwd=remote, capture_output=True, text=True, check=True)
    subprocess.run(["git", "commit", "-m", "init"], cwd=remote, capture_output=True, text=True, check=True)

    dest = tmp_path / "ws"
    clone_workspace(str(remote), None, dest)
    (dest / "out.md").write_text("# out\n", encoding="utf-8")

    assert commit_workspace(dest, "document") is True
    log = subprocess.run(
        ["git", "-C", str(dest), "log", "-1", "--pretty=%s"],
        capture_output=True, text=True, check=True,
    ).stdout.strip()
    assert log == "feat(document): AI 产物"


@_GIT_SKIP
def test_execute_doc_commits_archive_message(tmp_path, monkeypatch):
    """doc 阶段全链路：归档文件随 doc 阶段 git commit（docs(archive): 阶段文档归档）。"""
    remote = tmp_path / "remote-repo"
    remote.mkdir()
    for args in (
        ["init"], ["config", "user.name", "test"], ["config", "user.email", "test@example.com"],
    ):
        subprocess.run(["git", *args], cwd=remote, capture_output=True, text=True, check=True)
    (remote / "README.md").write_text("# demo repo\n", encoding="utf-8")
    subprocess.run(["git", "add", "-A"], cwd=remote, capture_output=True, text=True, check=True)
    subprocess.run(["git", "commit", "-m", "init"], cwd=remote, capture_output=True, text=True, check=True)
    monkeypatch.setenv("DLC_GIT_REPO", str(remote))
    monkeypatch.setenv("DLC_GIT_BRANCH", "main")

    ws = tmp_path / "work" / CONVERSATION_ID

    def _agent_archives():
        (ws / "requirements.md").write_text("# 需求\n", encoding="utf-8")
        archive_dir = ws / "archive"
        archive_dir.mkdir(parents=True, exist_ok=True)
        (archive_dir / "ARCHIVE.md").write_text("# 归档清单\n- requirements.md\n", encoding="utf-8")

    exe = _executor(_happy_client(on_status_get=_agent_archives), tmp_path)
    result = exe.execute(_context("document"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert any(a.uri == "archive/ARCHIVE.md" for a in result.artifacts)
    # 归档文件已随 doc 阶段 commit（message = docs(archive): 阶段文档归档）
    log = subprocess.run(
        ["git", "-C", str(ws), "log", "-1", "--pretty=%s"],
        capture_output=True, text=True, check=True,
    ).stdout.strip()
    assert log == _ARCHIVE_COMMIT_MSG
    assert "archive/ARCHIVE.md" in subprocess.run(
        ["git", "-C", str(ws), "ls-files"], capture_output=True, text=True, check=True
    ).stdout.splitlines()
