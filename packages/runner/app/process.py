from __future__ import annotations

import os
import signal
import subprocess
import threading
import time
from dataclasses import dataclass, field


@dataclass
class ProcessLimits:
    timeout_s: int = 600
    memory_mb: int = 4096
    max_output_bytes: int = 10 * 1024 * 1024
    cpu_s: int = 300


@dataclass
class ProcessResult:
    exit_code: int
    timed_out: bool
    stdout: str
    stderr: str
    duration_ms: int


class ProcessTimeout(Exception):
    """子进程墙钟超时（已被 SIGKILL 进程组）。"""


class ProcessCancelled(Exception):
    """运行被显式取消（cancel_event 触发，进程组已被 SIGKILL）。"""


def _preexec(limits: ProcessLimits) -> None:
    import resource
    if limits.memory_mb:
        mb = limits.memory_mb * 1024 * 1024
        try:
            resource.setrlimit(resource.RLIMIT_AS, (mb, mb))
        except (ValueError, OSError):
            pass
    if limits.cpu_s:
        try:
            resource.setrlimit(resource.RLIMIT_CPU, (limits.cpu_s, limits.cpu_s))
        except (ValueError, OSError):
            pass


def run_command(
    cmd: list[str],
    cwd: str,
    env: dict[str, str] | None,
    limits: ProcessLimits,
    cancel_event: threading.Event | None = None,
) -> ProcessResult:
    started = time.monotonic()
    proc = subprocess.Popen(
        cmd,
        cwd=cwd,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,          # setsid → 自成进程组，供 killpg
        preexec_fn=lambda: _preexec(limits),  # Unix-only（Linux 容器）
    )

    # 取消 watchdog：cancel_event 触发时 SIGKILL 整个进程组。
    # 用 done 事件 + 轮询而非裸 cancel_event.wait()，是为了在进程正常结束
    # 且未被取消时让 watchdog 退出，从而 join 能返回（裸 wait() 会永久阻塞）。
    done = threading.Event()
    watchdog: threading.Thread | None = None
    if cancel_event is not None:
        def _watchdog() -> None:
            while not done.is_set():
                if cancel_event.wait(0.02):
                    try:
                        os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
                    except (ProcessLookupError, PermissionError):
                        pass
                    return

        watchdog = threading.Thread(target=_watchdog, daemon=True)
        watchdog.start()

    timed_out = False
    try:
        out, err = proc.communicate(timeout=limits.timeout_s)
    except subprocess.TimeoutExpired:
        timed_out = True
        os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        out, err = proc.communicate()    # 收尸

    done.set()
    if watchdog is not None:
        watchdog.join()

    duration_ms = int((time.monotonic() - started) * 1000)
    if timed_out:
        raise ProcessTimeout(
            f"命令超时（>{limits.timeout_s}s），已杀进程组：{' '.join(cmd)}"
        )
    if cancel_event is not None and cancel_event.is_set():
        raise ProcessCancelled(f"运行被取消：{' '.join(cmd)}")
    return ProcessResult(
        exit_code=proc.returncode,
        timed_out=False,
        stdout=(out or "")[: limits.max_output_bytes],
        stderr=(err or "")[: limits.max_output_bytes],
        duration_ms=duration_ms,
    )
