"""run 登记表 + 产物端点 run 级寻址（ADR-011 D3）。

覆盖：
- run_registry：登记/读取/最新 run 解析/候选键顺序/回落 conversation_id；
- 执行器：workspace 目录键 = context.runId，缺失回落到 conversation_id；
- 端点：GET /v1/artifacts/content 支持 runId 显式定位、无 runId 时读该阶段最新 run，
  且旧数据（按 conversation_id 摆放）仍可读。
"""

from __future__ import annotations

import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import run_registry as rr
from app.conversation import generate_conversation_id
from app.main import app

client = TestClient(app)


# --------------------------------------------------------------------------
# run_registry 纯逻辑
# --------------------------------------------------------------------------


class _Ctx:
    """最小 context 替身：只需 runId 属性。"""

    def __init__(self, run_id: str | None = None) -> None:
        if run_id is not None:
            self.runId = run_id


def test_run_key_prefers_run_id_then_falls_back():
    assert rr.run_key(_Ctx("run-abc"), "conv-1") == "run-abc"
    assert rr.run_key(_Ctx(None), "conv-1") == "conv-1"
    assert rr.run_key(object(), "conv-1") == "conv-1"
    # 空白 runId 视为缺失
    assert rr.run_key(_Ctx("   "), "conv-1") == "conv-1"


def test_register_and_read_roundtrip(tmp_path):
    p = rr.register_run(
        tmp_path,
        run_id="run-1",
        project_id="proj",
        stage_id="develop",
        conversation_id="conv-1",
        attempt=2,
        goal_ref="GR-1",
    )
    assert p.exists()
    entry = rr.read_run(tmp_path, "run-1")
    assert entry is not None
    assert entry["projectId"] == "proj"
    assert entry["stageId"] == "develop"
    assert entry["attempt"] == 2
    assert entry["conversationId"] == "conv-1"
    assert entry["createdAt"]
    # 幂等覆盖
    rr.register_run(tmp_path, run_id="run-1", project_id="proj", stage_id="develop", attempt=3)
    assert rr.read_run(tmp_path, "run-1")["attempt"] == 3


def test_latest_run_filters_by_project_and_stage(tmp_path):
    rr.register_run(tmp_path, run_id="a", project_id="p1", stage_id="develop")
    time.sleep(0.01)
    rr.register_run(tmp_path, run_id="b", project_id="p1", stage_id="develop")
    rr.register_run(tmp_path, run_id="c", project_id="p1", stage_id="test")
    rr.register_run(tmp_path, run_id="d", project_id="p2", stage_id="develop")

    assert rr.latest_run_id(tmp_path, "p1", "develop") == "b"
    assert rr.latest_run_id(tmp_path, "p1", "test") == "c"
    assert rr.latest_run_id(tmp_path, "p2", "develop") == "d"
    assert rr.latest_run_id(tmp_path, "p9", "develop") is None


def test_candidate_keys_order_and_dedup(tmp_path):
    rr.register_run(tmp_path, run_id="latest", project_id="p1", stage_id="develop")
    keys = rr.candidate_keys(
        tmp_path,
        project_id="p1",
        stage_id="develop",
        conversation_id="conv-1",
        run_id="explicit",
    )
    assert keys == ["explicit", "latest", "conv-1"]

    keys2 = rr.candidate_keys(
        tmp_path, project_id="p1", stage_id="develop", conversation_id="conv-1"
    )
    assert keys2 == ["latest", "conv-1"]

    # 没有索引时退化为旧行为
    keys3 = rr.candidate_keys(
        tmp_path / "empty", project_id="p1", stage_id="develop", conversation_id="conv-1"
    )
    assert keys3 == ["conv-1"]


def test_corrupt_index_entry_is_ignored(tmp_path):
    d = rr.runs_dir(tmp_path)
    d.mkdir(parents=True)
    (d / "broken.json").write_text("{not json", encoding="utf-8")
    rr.register_run(tmp_path, run_id="good", project_id="p1", stage_id="develop")
    assert rr.latest_run_id(tmp_path, "p1", "develop") == "good"
    assert rr.read_run(tmp_path, "broken") is None


# --------------------------------------------------------------------------
# 执行器：workspace 目录键
# --------------------------------------------------------------------------


def test_ensure_workspace_uses_run_id(tmp_path):
    """runId 存在时目录名 = runId；缺失时回落 conversation_id。"""
    from app.openhands_executor import OpenHandsExecutor  # noqa: PLC0415 - 延迟导入避免循环

    ex = OpenHandsExecutor.__new__(OpenHandsExecutor)
    ex.workspace_base = tmp_path
    ex.read_only = False
    ex.sandbox_root = tmp_path / "sandbox"

    d1 = ex._ensure_workspace("proj", "conv-1", run_id="run-9")
    assert d1 == tmp_path / "run-9"
    d2 = ex._ensure_workspace("proj", "conv-1")
    assert d2 == tmp_path / "conv-1"


# --------------------------------------------------------------------------
# 端点：产物读取按 run 级定位
# --------------------------------------------------------------------------


@pytest.fixture()
def workspace_root(tmp_path, monkeypatch):
    ws = tmp_path / "ws"
    ws.mkdir()
    monkeypatch.setenv("DLC_OPENHANDS_WORKSPACE", str(ws))
    monkeypatch.setenv("DLC_SANDBOX_ROOT", str(tmp_path / "sandbox"))
    return ws


def _seed(ws: Path, dirname: str, uri: str, body: str = "hello") -> None:
    p = ws / dirname / uri
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(body, encoding="utf-8")


def test_artifact_reads_explicit_run_id(workspace_root):
    rr.register_run(
        workspace_root, run_id="run-a", project_id="proj-a", stage_id="develop"
    )
    _seed(workspace_root, "run-a", "docs/x.md", "run-a-content")

    resp = client.get(
        "/v1/artifacts/content",
        params={"projectId": "proj-a", "stageId": "develop", "uri": "docs/x.md", "runId": "run-a"},
    )
    assert resp.status_code == 200
    assert resp.json()["content"] == "run-a-content"


def test_artifact_falls_back_to_latest_run(workspace_root):
    rr.register_run(workspace_root, run_id="run-old", project_id="proj-b", stage_id="develop")
    time.sleep(0.01)
    rr.register_run(workspace_root, run_id="run-new", project_id="proj-b", stage_id="develop")
    _seed(workspace_root, "run-old", "docs/y.md", "old")
    _seed(workspace_root, "run-new", "docs/y.md", "new")

    resp = client.get(
        "/v1/artifacts/content",
        params={"projectId": "proj-b", "stageId": "develop", "uri": "docs/y.md"},
    )
    assert resp.status_code == 200
    assert resp.json()["content"] == "new"


def test_artifact_still_reads_legacy_conversation_dir(workspace_root):
    conv = generate_conversation_id("proj-c", "develop", None)
    _seed(workspace_root, conv, "docs/z.md", "legacy")

    resp = client.get(
        "/v1/artifacts/content",
        params={"projectId": "proj-c", "stageId": "develop", "uri": "docs/z.md"},
    )
    assert resp.status_code == 200
    assert resp.json()["content"] == "legacy"


def test_artifact_404_when_missing(workspace_root):
    resp = client.get(
        "/v1/artifacts/content",
        params={"projectId": "proj-d", "stageId": "develop", "uri": "docs/none.md"},
    )
    assert resp.status_code == 404