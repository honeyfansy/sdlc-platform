import threading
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


def test_drain_times_out_without_blocking(monkeypatch):
    release = threading.Event()
    started = threading.Event()

    def fake_run_command(cmd, cwd, env, limits, cancel_event=None):
        started.set()
        release.wait(timeout=30)
        return ProcessResult(exit_code=0, timed_out=False, stdout="", stderr="", duration_ms=1)

    monkeypatch.setattr("app.run_manager.run_command", fake_run_command)
    mgr = RunManager(max_runs=2)
    mgr.submit(
        "rid-hung",
        {
            "run_id": "rid-hung",
            "working_dir": "/tmp",
            "llm": {"model": "m", "base_url": "http://gw", "api_key": "k"},
            "prompt": "echo ok",
            "limits": {"timeout_s": 30, "memory_mb": 512, "max_output_bytes": 1024},
        },
    )
    assert started.wait(timeout=2), "run_command 未在预期时间内启动"

    t0 = time.monotonic()
    mgr.drain(timeout_s=0.2)
    elapsed = time.monotonic() - t0
    # 有界等待：超时后不再阻塞（旧实现 shutdown(wait=True) 会永久挂死）
    assert elapsed < 5
    assert mgr.snapshot()["in_flight"] == 1

    # 放行挂死的 run，让其正常结束，避免非 daemon 线程在解释器退出时挂起
    release.set()
    for _ in range(100):
        if mgr.snapshot()["in_flight"] == 0:
            break
        time.sleep(0.05)
    assert mgr.snapshot()["in_flight"] == 0
