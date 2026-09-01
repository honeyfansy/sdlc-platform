from __future__ import annotations

import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any

from .process import (
    ProcessCancelled,
    ProcessLimits,
    ProcessResult,
    ProcessTimeout,
    run_command,
)
from .drivers import LLMConfig, get_driver


@dataclass
class RunState:
    run_id: str
    status: str = "queued"
    result: dict[str, Any] = field(default_factory=dict)
    cancel_event: threading.Event = field(default_factory=threading.Event)


class RunManager:
    def __init__(self, max_runs: int | None = None) -> None:
        self._max = max_runs if max_runs is not None else _read_max_runs()
        self._lock = threading.Lock()
        self._runs: dict[str, RunState] = {}
        self._peak = 0
        self._total = 0
        self._executor = ThreadPoolExecutor(max_workers=self._max)

    def submit(self, run_id, body) -> RunState:
        with self._lock:
            if run_id in self._runs:
                # 幂等：返回现有状态的快照
                return RunState(run_id=run_id, status=self._runs[run_id].status)
            st = RunState(run_id=run_id)
            self._runs[run_id] = st
            self._total += 1
            snapshot = RunState(run_id=st.run_id, status=st.status)
        self._executor.submit(self._execute, run_id, body)
        # 返回提交时刻的快照，避免线程池立即推进状态后响应读到 running/finished
        return snapshot

    def _execute(self, run_id, body) -> None:
        with self._lock:
            st = self._runs[run_id]
            if st.cancel_event.is_set():
                # queued 阶段已被取消：不 spawn，直接置 cancelled
                st.status = "cancelled"
                return
            st.status = "running"
            self._refresh_peak()
        try:
            cli = os.environ.get("DLC_CLI", "claude")
            driver = get_driver(cli)
            llm = LLMConfig(**body["llm"])
            cmd = driver.build_command(run_id, body["prompt"], body["working_dir"], llm)
            env = {**os.environ, **driver.build_env(llm)}
            limits = ProcessLimits(**body.get("limits", {}))
            result = run_command(
                cmd, body["working_dir"], env, limits, cancel_event=st.cancel_event
            )
            with self._lock:
                if st.cancel_event.is_set():
                    # run_command 正常返回但期间被取消：置 cancelled 而非 finished/failed
                    st.status = "cancelled"
                else:
                    st.result = {"exit_code": result.exit_code, "error_summary": result.stderr}
                    st.status = "finished" if result.exit_code == 0 else "failed"
        except ProcessCancelled:
            with self._lock:
                st.status = "cancelled"
        except ProcessTimeout:
            with self._lock:
                st.status = "timeout"
        except Exception as exc:  # noqa: BLE001 —— 折叠为 failed，不外抛
            with self._lock:
                st.status = "failed"
                st.result = {"error_summary": f"{type(exc).__name__}: {exc}"}

    def get(self, run_id):
        with self._lock:
            return self._runs.get(run_id)

    def cancel(self, run_id):
        with self._lock:
            st = self._runs.get(run_id)
            if st is None:
                return None
            st.cancel_event.set()
            if st.status in ("queued", "running"):
                st.status = "cancelled"
            # 返回快照，避免调用方读到被 _execute 后续改写的状态
            return RunState(run_id=run_id, status=st.status)

    def snapshot(self) -> dict:
        with self._lock:
            active = sum(1 for r in self._runs.values() if r.status in ("queued", "running"))
            return {
                "in_flight": active,
                "peak": self._peak,
                "total": self._total,
                "max_concurrency": self._max,
                "utilization": round(active / self._max, 3) if self._max else 0.0,
            }

    def drain(self, timeout_s: float) -> None:
        deadline = time.monotonic() + timeout_s
        drained = False
        while time.monotonic() < deadline:
            with self._lock:
                active = sum(1 for r in self._runs.values() if r.status in ("queued", "running"))
            if active == 0:
                drained = True
                break
            time.sleep(0.1)
        # 有界等待：in-flight 归零则 join 剩余线程；超时则不再阻塞，进程退出时回收
        self._executor.shutdown(wait=drained)

    def _refresh_peak(self) -> None:
        active = sum(1 for r in self._runs.values() if r.status in ("queued", "running"))
        if active > self._peak:
            self._peak = active


def _read_max_runs() -> int:
    try:
        return max(int(os.environ.get("DLC_RUNNER_MAX_RUNS", "8")), 1)
    except ValueError:
        return 8


_manager = RunManager()
