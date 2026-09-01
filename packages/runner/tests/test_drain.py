import time

from app.process import ProcessResult
from app.run_manager import RunManager


def test_drain_waits_for_in_flight_to_zero(monkeypatch):
    fake = ProcessResult(exit_code=0, timed_out=False, stdout="", stderr="", duration_ms=1)

    def fake_run_command(cmd, cwd, env, limits, cancel_event=None):
        time.sleep(0.2)
        return fake

    monkeypatch.setattr("app.run_manager.run_command", fake_run_command)
    mgr = RunManager(max_runs=2)
    mgr.submit(
        "rid-drain",
        {
            "run_id": "rid-drain",
            "working_dir": "/tmp",
            "llm": {"model": "m", "base_url": "http://gw", "api_key": "k"},
            "prompt": "echo ok",
            "limits": {"timeout_s": 30, "memory_mb": 512, "max_output_bytes": 1024},
        },
    )
    mgr.drain(timeout_s=5)
    assert mgr.snapshot()["in_flight"] == 0
