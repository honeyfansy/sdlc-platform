# packages/runner/tests/test_runs.py
import threading
import time
from fastapi.testclient import TestClient
from app.main import app

client = TestClient(app)
AUTH = {"X-Runner-API-Key": "dlc-dev-key"}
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
    from app.run_manager import RunManager

    fake = ProcessResult(exit_code=0, timed_out=False, stdout="", stderr="", duration_ms=1)
    monkeypatch.setattr("app.run_manager.run_command", lambda *a, **kw: fake)
    # fresh manager，避免与其它用例共享 _manager 单例 / 共享 run_id
    monkeypatch.setattr("app.main._manager", RunManager(max_runs=2))

    os.makedirs("/tmp/rid-1", exist_ok=True)
    resp = client.post("/v1/runs", json=BODY, headers=AUTH)
    assert resp.status_code == 201
    assert resp.json()["status"] == "queued"
    # 轮询直到终态（测试用 mock 场景驱动，见 conftest）
    for _ in range(50):
        st = client.get("/v1/runs/rid-1", headers=AUTH).json()
        if st["status"] in ("finished", "failed", "timeout", "cancelled"):
            break
        time.sleep(0.1)
    assert st["status"] == "finished"


def test_idempotent_same_run_id(monkeypatch):
    from app.process import ProcessResult
    from app.run_manager import RunManager

    fake = ProcessResult(exit_code=0, timed_out=False, stdout="", stderr="", duration_ms=1)
    monkeypatch.setattr("app.run_manager.run_command", lambda *a, **kw: fake)
    mgr = RunManager(max_runs=2)
    monkeypatch.setattr("app.main._manager", mgr)

    r1 = client.post("/v1/runs", json=BODY, headers=AUTH).json()
    r2 = client.post("/v1/runs", json=BODY, headers=AUTH).json()
    assert r1["run_id"] == r2["run_id"] == "rid-1"
    # 第二次 POST 未 spawn（total 仍为 1）
    assert mgr.snapshot()["total"] == 1


def test_cancel_transitions_to_cancelled(monkeypatch):
    from app.process import ProcessCancelled
    from app.run_manager import RunManager

    started = threading.Event()

    def fake_run_command(cmd, cwd, env, limits, cancel_event=None):
        started.set()
        while not cancel_event.is_set():
            time.sleep(0.01)
        raise ProcessCancelled("cancelled")

    monkeypatch.setattr("app.run_manager.run_command", fake_run_command)
    monkeypatch.setattr("app.main._manager", RunManager(max_runs=2))

    resp = client.post("/v1/runs", json=BODY, headers=AUTH)
    assert resp.status_code == 201
    assert started.wait(timeout=2), "run_command 未在预期时间内启动"

    cresp = client.post("/v1/runs/rid-1/cancel", headers=AUTH)
    assert cresp.status_code == 200

    status = None
    for _ in range(100):
        status = client.get("/v1/runs/rid-1", headers=AUTH).json()["status"]
        if status == "cancelled":
            break
        time.sleep(0.05)
    assert status == "cancelled"
