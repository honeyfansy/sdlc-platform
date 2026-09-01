from __future__ import annotations

import os
import threading
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any

from .process import ProcessLimits, ProcessResult, ProcessTimeout, run_command
from .drivers import LLMConfig, get_driver


@dataclass
class RunState:
    run_id: str
    status: str = "queued"
    result: dict[str, Any] = field(default_factory=dict)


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
            st.status = "running"
            self._refresh_peak()
        try:
            cli = os.environ.get("DLC_CLI", "claude")
            driver = get_driver(cli)
            llm = LLMConfig(**body["llm"])
            cmd = driver.build_command(run_id, body["prompt"], body["working_dir"], llm)
            env = {**os.environ, **driver.build_env(llm)}
            limits = ProcessLimits(**body.get("limits", {}))
            result = run_command(cmd, body["working_dir"], env, limits)
            with self._lock:
                st.result = {"exit_code": result.exit_code, "error_summary": result.stderr}
                st.status = "finished" if result.exit_code == 0 else "failed"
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
            if st.status in ("queued", "running"):
                st.status = "cancelled"
            return st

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
