"""ADR-015 P1 可见性：侧车阶段内进度读取（agent 执行轨迹 JSONL 尾部）。"""
import json
from pathlib import Path

from app.agent_trace import read_trace_tail


def test_read_trace_tail_reads_last_n_and_skips_bad_lines(tmp_path: Path):
    p = tmp_path / "conv-1.jsonl"
    lines = [
        json.dumps({"type": "run_start", "n": 0}),
        "not-json",
        json.dumps({"type": "poll", "n": 1}),
        json.dumps({"type": "poll", "n": 2}),
    ]
    p.write_text("\n".join(lines) + "\n", encoding="utf-8")
    assert read_trace_tail(tmp_path, "conv-1", 2) == [
        {"type": "poll", "n": 1},
        {"type": "poll", "n": 2},
    ]


def test_read_trace_tail_missing_file_returns_empty(tmp_path: Path):
    assert read_trace_tail(tmp_path, "missing", 10) == []


def test_progress_endpoint_reads_trace_by_conversation(tmp_path: Path, monkeypatch):
    from fastapi.testclient import TestClient
    from app.conversation import generate_conversation_id
    from app.main import app

    conv = generate_conversation_id("proj-x", "develop", None)
    traces = tmp_path / "traces"
    traces.mkdir()
    (traces / f"{conv}.jsonl").write_text(
        json.dumps({"type": "run_start"}) + "\n" + json.dumps({"type": "poll", "n": 1}) + "\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("DLC_OPENHANDS_WORKSPACE", str(tmp_path / "ws"))
    monkeypatch.setenv("DLC_AGENT_TRACES_DIR", str(traces))
    client = TestClient(app)
    res = client.get("/v1/stages/progress", params={"projectId": "proj-x", "stageId": "develop"})
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["conversationId"] == conv
    assert body["count"] == 2
    assert body["entries"][1] == {"type": "poll", "n": 1}
