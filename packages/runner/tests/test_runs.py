# packages/runner/tests/test_runs.py
import time
from fastapi.testclient import TestClient
from app.main import app

client = TestClient(app)
BODY = {
    "run_id": "rid-1",
    "working_dir": "/tmp/rid-1",
    "llm": {"model": "m", "base_url": "http://gw", "api_key": "k"},
    "prompt": "echo ok",
    "limits": {"timeout_s": 30, "memory_mb": 512, "max_output_bytes": 1024},
}

def test_create_and_poll_to_finished(monkeypatch):
    import os
    from app.process import ProcessResult

    fake = ProcessResult(exit_code=0, timed_out=False, stdout="", stderr="", duration_ms=1)
    monkeypatch.setattr("app.run_manager.run_command", lambda *a, **kw: fake)

    os.makedirs("/tmp/rid-1", exist_ok=True)
    resp = client.post("/v1/runs", json=BODY)
    assert resp.status_code == 201
    assert resp.json()["status"] == "queued"
    # 轮询直到终态（测试用 mock 场景驱动，见 conftest）
    for _ in range(50):
        st = client.get("/v1/runs/rid-1").json()
        if st["status"] in ("finished", "failed", "timeout", "cancelled"):
            break
        time.sleep(0.1)
    assert st["status"] == "finished"

def test_idempotent_same_run_id():
    r1 = client.post("/v1/runs", json=BODY).json()
    r2 = client.post("/v1/runs", json=BODY).json()
    assert r1["run_id"] == r2["run_id"] == "rid-1"
