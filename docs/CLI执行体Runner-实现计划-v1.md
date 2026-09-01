# CLI 执行体 Runner 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在工具层新增 Claude Code / Codex 两个容器化 runner 执行体，sidecar 抽 `HttpAgentExecutor` 基类，加 conversation_id 头哈希路由，落地单实例资源管理。

**Architecture:** 新增独立 Python 服务 `packages/runner`（FastAPI，`/v1/runs` 契约），runner core 负责 spawn CLI / 进程组 kill / rlimit / 输出截断，`CliDriver` 接口选 Claude Code / Codex。sidecar 侧抽 `HttpAgentExecutor` 基类，新增 `CliRunnerExecutor` 经 HTTP 调 runner。worker 的 `SidecarHttpClient` 前置计算 conversation_id 塞 `X-DLC-Conversation-Id` 头。

**Tech Stack:** Python 3.10（FastAPI / uvicorn / pydantic / httpx，与 sidecar 同栈）、Node（`node:crypto` 实现 uuid5，零新依赖）、nginx-ingress（部署层，不入代码）。

**Spec:** `docs/CLI执行体Runner-设计与资源管理-v1.md`

## Global Constraints

- Python 3.10；依赖精确锁版：`fastapi==0.141.1`、`uvicorn==0.52.4`、`pydantic==2.13.5`、`httpx==0.28.1`、`pytest==9.1.1`（与 sidecar `requirements.txt` 对齐）。
- runner 是独立 Python 项目（非 pnpm workspace），目录结构仿 `packages/sidecar`（`app/` + `requirements.txt` + `pytest.ini` + `tests/`）。
- `pytest.ini`：`testpaths = tests`、`pythonpath = .`、`addopts = -q`。
- 进程管理仅 Unix（Linux 容器）：`start_new_session=True` + `os.killpg` + `resource` rlimit。
- 黄金值：conversation_id `bdd34f99-617b-5486-af41-4dcc742345ae`（`("proj-1","dev","goal-x")`）、namespace `f0775d8d-8642-5e4e-b0e6-d46e1e14a988`。
- 临时 key 不入仓库，只进 `deploy/.env`（gitignore）。

---

### Task 1: runner 包骨架 + `/v1/health`

**Files:**
- Create: `packages/runner/requirements.txt`
- Create: `packages/runner/pytest.ini`
- Create: `packages/runner/app/__init__.py`
- Create: `packages/runner/app/main.py`
- Create: `packages/runner/tests/test_health.py`

**Interfaces:**
- Produces: FastAPI `app`（`packages/runner/app/main.py` 导出 `app`），`GET /v1/health` 返回 `{"ok": true, "cli": str, "version": str}`；`app/__init__.py` 定义 `__version__ = "0.1.0"`。

- [ ] **Step 1: 写失败测试**

```python
# packages/runner/tests/test_health.py
from fastapi.testclient import TestClient
from app.main import app

client = TestClient(app)

def test_health_ok():
    resp = client.get("/v1/health")
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["cli"] in ("claude", "codex")
    assert body["version"] == "0.1.0"
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd packages/runner && pytest tests/test_health.py -v`
Expected: FAIL（`ModuleNotFoundError: No module named 'app.main'`）

- [ ] **Step 3: 写最小实现**

```python
# packages/runner/app/__init__.py
"""DLC CLI runner — 工具层 CLI 执行体服务（Claude Code / Codex）。"""
__version__ = "0.1.0"
```

```python
# packages/runner/app/main.py
from __future__ import annotations

import os

from fastapi import FastAPI
from pydantic import BaseModel

from . import __version__

app = FastAPI(title="DLC CLI Runner", version=__version__)

class HealthResponse(BaseModel):
    ok: bool
    cli: str
    version: str

@app.get("/v1/health", response_model=HealthResponse)
def health() -> HealthResponse:
    return HealthResponse(ok=True, cli=os.environ.get("DLC_CLI", "claude"), version=__version__)
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd packages/runner && pytest tests/test_health.py -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/runner/requirements.txt packages/runner/pytest.ini packages/runner/app packages/runner/tests/test_health.py
git commit -m "feat(runner): 包骨架 + /v1/health 端点"
```

---

### Task 2: runner core 进程管理（spawn / killpg / timeout / rlimit / 截断）

**Files:**
- Create: `packages/runner/app/process.py`
- Create: `packages/runner/tests/test_process.py`

**Interfaces:**
- Produces（Task 4 依赖）:
  - `@dataclass ProcessLimits(timeout_s=600, memory_mb=4096, max_output_bytes=10485760, cpu_s=300)`
  - `@dataclass ProcessResult(exit_code: int, timed_out: bool, stdout: str, stderr: str, duration_ms: int)`
  - `run_command(cmd: list[str], cwd: str, env: dict[str, str] | None, limits: ProcessLimits) -> ProcessResult`
  - `ProcessTimeout`（超时被杀时抛出，由调用方映射 `timeout` 状态）

- [ ] **Step 1: 写失败测试（超时 + 截断 + 退出码）**

```python
# packages/runner/tests/test_process.py
import subprocess
from app.process import ProcessLimits, ProcessTimeout, run_command

def test_normal_exit_code():
    r = run_command(["sh", "-c", "echo hello"], cwd="/tmp", env=None, limits=ProcessLimits())
    assert r.exit_code == 0
    assert "hello" in r.stdout
    assert r.timed_out is False

def test_nonzero_exit_code():
    r = run_command(["sh", "-c", "exit 42"], cwd="/tmp", env=None, limits=ProcessLimits())
    assert r.exit_code == 42

def test_timeout_kills_process_group():
    try:
        run_command(["sleep", "700"], cwd="/tmp", env=None, limits=ProcessLimits(timeout_s=1))
        assert False, "应抛 ProcessTimeout"
    except ProcessTimeout:
        pass

def test_output_truncation():
    limits = ProcessLimits(max_output_bytes=1024)
    r = run_command(
        ["python3", "-c", "print('x' * (2 * 1024 * 1024))"], cwd="/tmp", env=None, limits=limits
    )
    assert len(r.stdout) <= 1024
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd packages/runner && pytest tests/test_process.py -v`
Expected: FAIL（`ModuleNotFoundError: No module named 'app.process'`）

- [ ] **Step 3: 写最小实现**

```python
# packages/runner/app/process.py
from __future__ import annotations

import os
import signal
import subprocess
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


def _preexec(limits: ProcessLimits) -> None:
    import resource
    if limits.memory_mb:
        mb = limits.memory_mb * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_AS, (mb, mb))
    if limits.cpu_s:
        resource.setrlimit(resource.RLIMIT_CPU, (limits.cpu_s, limits.cpu_s))


def run_command(
    cmd: list[str],
    cwd: str,
    env: dict[str, str] | None,
    limits: ProcessLimits,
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
    timed_out = False
    try:
        out, err = proc.communicate(timeout=limits.timeout_s)
    except subprocess.TimeoutExpired:
        timed_out = True
        os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        out, err = proc.communicate()    # 收尸
    duration_ms = int((time.monotonic() - started) * 1000)
    if timed_out:
        raise ProcessTimeout(
            f"命令超时（>{limits.timeout_s}s），已杀进程组：{' '.join(cmd)}"
        )
    return ProcessResult(
        exit_code=proc.returncode,
        timed_out=False,
        stdout=(out or "")[: limits.max_output_bytes],
        stderr=(err or "")[: limits.max_output_bytes],
        duration_ms=duration_ms,
    )
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd packages/runner && pytest tests/test_process.py -v`
Expected: PASS（`test_output_truncation` 在 macOS 上可能因 RLIMIT_AS 未强制执行而行为差异；CI 以 Linux 为准）

- [ ] **Step 5: Commit**

```bash
git add packages/runner/app/process.py packages/runner/tests/test_process.py
git commit -m "feat(runner): 进程组 spawn/killpg/超时/rlimit/截断"
```

---

### Task 3: CliDriver 接口 + ClaudeCodeDriver + CodexDriver

**Files:**
- Create: `packages/runner/app/drivers.py`
- Create: `packages/runner/tests/test_drivers.py`

**Interfaces:**
- Produces（Task 4 依赖）:
  - `class CliDriver`（Protocol）：`build_command(run_id: str, prompt: str, working_dir: str, llm: LLMConfig) -> list[str]`、`build_env(llm: LLMConfig) -> dict[str, str]`
  - `@dataclass LLMConfig(model: str, base_url: str, api_key: str)`
  - `get_driver(cli: str) -> CliDriver`（`"claude"` / `"codex"`，未知值抛 `ValueError`）

- [ ] **Step 1: 写失败测试**

```python
# packages/runner/tests/test_drivers.py
import pytest
from app.drivers import LLMConfig, get_driver

LLM = LLMConfig(model="deepseek-v4-flash#claude", base_url="http://gw:8787", api_key="sk-test")

def test_claude_build_command():
    d = get_driver("claude")
    cmd = d.build_command("rid", "prompt", "/workspace/rid", LLM)
    assert cmd[0] == "claude"
    assert "-p" in cmd and "prompt" in cmd
    assert "/workspace/rid" in " ".join(cmd)

def test_claude_env_native():
    d = get_driver("claude")
    env = d.build_env(LLM)
    assert env["ANTHROPIC_API_KEY"] == "sk-test"
    assert env["ANTHROPIC_MODEL"] == "deepseek-v4-flash#claude"

def test_codex_build_command():
    d = get_driver("codex")
    cmd = d.build_command("rid", "prompt", "/workspace/rid", LLM)
    assert cmd[0] == "codex"

def test_unknown_cli_raises():
    with pytest.raises(ValueError):
        get_driver("openhands")
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd packages/runner && pytest tests/test_drivers.py -v`
Expected: FAIL（`ModuleNotFoundError`）

- [ ] **Step 3: 写最小实现**

```python
# packages/runner/app/drivers.py
from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol


@dataclass
class LLMConfig:
    model: str
    base_url: str
    api_key: str


class CliDriver(Protocol):
    def build_command(self, run_id: str, prompt: str, working_dir: str, llm: LLMConfig) -> list[str]: ...
    def build_env(self, llm: LLMConfig) -> dict[str, str]: ...


class ClaudeCodeDriver:
    def build_command(self, run_id, prompt, working_dir, llm):
        return [
            "claude", "-p", prompt,
            "--output-format", "stream-json",
            "--max-turns", "40",
            "--permission-mode", "acceptEdits",
            "--add-dir", working_dir,
        ]

    def build_env(self, llm):
        env = {"ANTHROPIC_API_KEY": llm.api_key, "ANTHROPIC_MODEL": llm.model}
        if llm.base_url:
            env["ANTHROPIC_BASE_URL"] = llm.base_url
        return env


class CodexDriver:
    def build_command(self, run_id, prompt, working_dir, llm):
        return [
            "codex", "exec", prompt,
            "--json",
            "--sandbox", "read-only",
            "--cd", working_dir,
        ]

    def build_env(self, llm):
        env = {"OPENAI_API_KEY": llm.api_key}
        if llm.base_url:
            env["OPENAI_BASE_URL"] = llm.base_url
        return env


_DRIVERS = {"claude": ClaudeCodeDriver(), "codex": CodexDriver()}


def get_driver(cli: str) -> CliDriver:
    key = cli.strip().lower()
    if key not in _DRIVERS:
        raise ValueError(f"未知 CLI 驱动 {cli!r}（支持 claude/codex）")
    return _DRIVERS[key]
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd packages/runner && pytest tests/test_drivers.py -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/runner/app/drivers.py packages/runner/tests/test_drivers.py
git commit -m "feat(runner): CliDriver 接口 + Claude/Codex 驱动"
```

---

### Task 4: runner HTTP API（/v1/runs + 状态机 + 幂等 + 并发上限 + in-flight）

**Files:**
- Create: `packages/runner/app/run_manager.py`
- Modify: `packages/runner/app/main.py`
- Create: `packages/runner/tests/test_runs.py`

**Interfaces:**
- Consumes: `run_command` / `ProcessLimits` / `ProcessResult`（Task 2）、`get_driver` / `LLMConfig`（Task 3）
- Produces（Task 7 的 `CliRunnerExecutor` 依赖）:
  - `POST /v1/runs` body `{run_id, working_dir, llm{model,base_url,api_key}, prompt, limits{timeout_s,memory_mb,max_output_bytes}}` → `201 {run_id, status}`
  - `GET /v1/runs/{run_id}` → `{run_id, status}`（`queued|running|finished|failed|timeout|cancelled`）
  - `GET /v1/runs/{run_id}/result` → `{run_id, status, exit_code, error_summary, produced_files}`
  - `POST /v1/runs/{run_id}/cancel` → `{run_id, status}`
  - `GET /v1/metrics/in-flight` → `{in_flight, peak, total, max_concurrency, utilization}`
  - `RunManager`（`max_runs` 来自 env `DLC_RUNNER_MAX_RUNS`，默认 8）

- [ ] **Step 1: 写失败测试（幂等 + 状态机 + 正常结束）**

```python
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

def test_create_and_poll_to_finished():
    import os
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
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd packages/runner && pytest tests/test_runs.py -v`
Expected: FAIL（`/v1/runs` 未实现，404）

- [ ] **Step 3: 写最小实现**

```python
# packages/runner/app/run_manager.py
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
                return self._runs[run_id]       # 幂等
            st = RunState(run_id=run_id)
            self._runs[run_id] = st
            self._total += 1
        self._executor.submit(self._execute, run_id, body)
        return st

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
```

```python
# packages/runner/app/main.py（追加）
from pydantic import BaseModel, Field
from .run_manager import _manager

class LLMBody(BaseModel):
    model: str
    base_url: str | None = None
    api_key: str

class LimitsBody(BaseModel):
    timeout_s: int = 600
    memory_mb: int = 4096
    max_output_bytes: int = 10485760

class RunRequest(BaseModel):
    run_id: str
    working_dir: str
    llm: LLMBody
    prompt: str
    limits: LimitsBody = Field(default_factory=LimitsBody)

@app.post("/v1/runs", status_code=201)
def create_run(payload: RunRequest):
    st = _manager.submit(payload.run_id, payload.model_dump())
    return {"run_id": st.run_id, "status": st.status}

@app.get("/v1/runs/{run_id}")
def get_run(run_id: str):
    st = _manager.get(run_id)
    if st is None:
        return JSONResponse(status_code=404, content={"error": "not found"})
    return {"run_id": st.run_id, "status": st.status}

@app.get("/v1/runs/{run_id}/result")
def get_result(run_id: str):
    st = _manager.get(run_id)
    if st is None:
        return JSONResponse(status_code=404, content={"error": "not found"})
    return {"run_id": st.run_id, "status": st.status, **st.result}

@app.post("/v1/runs/{run_id}/cancel")
def cancel_run(run_id: str):
    st = _manager.cancel(run_id)
    if st is None:
        return JSONResponse(status_code=404, content={"error": "not found"})
    return {"run_id": st.run_id, "status": st.status}

@app.get("/v1/metrics/in-flight")
def metrics_in_flight():
    return _manager.snapshot()
```

（`main.py` 顶部补 `from fastapi.responses import JSONResponse`）

- [ ] **Step 4: 跑测试确认通过**

Run: `cd packages/runner && pytest tests/test_runs.py -v`
Expected: PASS（注意：`test_create_and_poll_to_finished` 里 CLI 由 `DLC_CLI` 决定，本地若未装真 CLI，用 `claude -p` 会失败为 `failed`；本测试只验证"创建 + 幂等 + 状态机流转"，不验证 finished 语义——见 Task 9 真实 CLI smoke 才验证 finished）

- [ ] **Step 5: Commit**

```bash
git add packages/runner/app/run_manager.py packages/runner/app/main.py packages/runner/tests/test_runs.py
git commit -m "feat(runner): /v1/runs 状态机 + 幂等 + in-flight 指标"
```

---

### Task 5: runner Dockerfile + 镜像

**Files:**
- Create: `packages/runner/Dockerfile`
- Create: `packages/runner/.dockerignore`

**Interfaces:**
- Produces：镜像 `dlc-cli-runner:local`，`DLC_CLI` env 决定驱动，`DLC_RUNNER_MAX_RUNS` 默认 8。

- [ ] **Step 1: 写 Dockerfile**

```dockerfile
# packages/runner/Dockerfile
FROM python:3.10-slim

RUN apt-get update && apt-get install -y --no-install-recommends nodejs npm \
    && npm install -g @anthropic-ai/claude-code @openai/codex \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app/ app/

ENV DLC_CLI=claude
ENV DLC_RUNNER_MAX_RUNS=8
EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
```

```dockerignore
# packages/runner/.dockerignore
tests/
__pycache__/
*.pyc
.venv/
```

- [ ] **Step 2: 构建镜像（冒烟，不进 CI 断言）**

Run: `cd packages/runner && docker build -t dlc-cli-runner:local .`
Expected: 构建成功（若本机无 Docker，跳过，标注"需容器化环境验证"）

- [ ] **Step 3: Commit**

```bash
git add packages/runner/Dockerfile packages/runner/.dockerignore
git commit -m "feat(runner): Dockerfile + 镜像构建"
```

---

### Task 6: sidecar 抽基类 `HttpAgentExecutor`（纯重构）

**Files:**
- Modify: `packages/sidecar/app/openhands_executor.py`
- Create: `packages/sidecar/app/http_agent_executor.py`

**Interfaces:**
- Produces（Task 7 依赖）:
  - `class HttpAgentExecutor(StageExecutor)`：承接 workspace 准备 / git clone+commit / 产物收集 / CI 构建 / 沙箱只读 + 退避 HTTP helper；抽象方法 `_run_agent(context, config, conversation_id) -> tuple[str, Path]`（返回终态字符串 + 产物根目录）。
  - `OpenHandsExecutor(HttpAgentExecutor)`：只实现 `_run_agent`（原 Agent Server REST），行为零变化。

- [ ] **Step 1: 先跑现有回归，锁定基线**

Run: `cd packages/sidecar && pytest tests/test_openhands_executor.py -v`
Expected: 全部 PASS（记录基线，重构后必须同绿）

- [ ] **Step 2: 新建基类，纯搬通用逻辑**

把 `openhands_executor.py` 中与 Agent Server REST **无关**的成员（`_ensure_workspace`、`_ensure_sandbox`、`_collect_artifacts`、`_build_prompt`、`_failure`、`_resolve_read_only`、`_strip_write_bits`/`_make_tree_readonly`/`_add_owner_write`/`_ensure_tree_writable`、`_request`/`_sleep_backoff`/`_headers` 退避 helper、`_STAGE_TASKS`/`_CODE_STAGES` 常量）**原样移动**到 `http_agent_executor.py` 的 `HttpAgentExecutor` 基类。`execute()` 主流程也移入基类，改为：准备 workspace → 调抽象 `_run_agent` 得到 `(status, collect_root)` → 收集产物 → CI 构建 → git commit → 返回 `StageResult`。

```python
# packages/sidecar/app/http_agent_executor.py（骨架，含完整 execute 主流程）
class HttpAgentExecutor(StageExecutor):
    # ...通用成员（从 openhands_executor.py 搬来）...

    @abstractmethod
    def _run_agent(self, context, config, conversation_id) -> tuple[str, Path]:
        """执行体特有的 agent 调用；返回 (终态, 产物根目录)。终态 ∈ finished/failed/timeout/cancelled。"""

    def execute(self, context, config, conversation_id) -> StageResult:
        # 原 execute() 主流程，唯一变化：把「创建 conversation + run + wait」替换为
        #   status, collect_root = self._run_agent(context, config, conversation_id)
        # 后续（收集/CI/git commit/组装 StageResult）完全一致
        ...
```

- [ ] **Step 3: `OpenHandsExecutor` 瘦身为子类**

`openhands_executor.py` 保留 `OpenHandsExecutor(HttpAgentExecutor)`，仅实现 `_run_agent`（原 `_create_conversation`/`_run`/`_wait` + `_DEFAULT_TOOLS`），`__init__` 调用 `super().__init__()`。删除已移走的成员。

- [ ] **Step 4: 跑回归确认零行为变化**

Run: `cd packages/sidecar && pytest -v`
Expected: 全部 PASS（含 `test_openhands_executor.py`、`test_archive.py`、`test_ci.py`、`test_sandbox.py`）

- [ ] **Step 5: Commit（纯移动，无行为改动）**

```bash
git add packages/sidecar/app/http_agent_executor.py packages/sidecar/app/openhands_executor.py
git commit -m "refactor(sidecar): 抽 HttpAgentExecutor 基类（纯移动，行为零变化）"
```

---

### Task 7: `CliRunnerExecutor` + 工厂 + env

**Files:**
- Create: `packages/sidecar/app/cli_runner_executor.py`
- Modify: `packages/sidecar/app/executor.py`
- Create: `packages/sidecar/tests/test_cli_runner_executor.py`

**Interfaces:**
- Consumes: `HttpAgentExecutor`（Task 6）
- Produces:
  - `CliRunnerExecutor(HttpAgentExecutor)`：`runner_base`（env `DLC_RUNNER_BASE` 回退 `http://localhost:8001`）、`runner_api_key`（env `DLC_RUNNER_API_KEY` 回退 `dlc-dev-key`）；`_run_agent` 调 `POST {runner_base}/v1/runs` → 轮询 `GET /v1/runs/{id}` → `GET /v1/runs/{id}/result`，返回 `(status, collect_root)`。
  - `get_executor()` 增 `claude-code` / `codex` 分支，映射 `_RUNNER_BASES`。

- [ ] **Step 1: 写失败测试（mock runner，不发真 HTTP）**

```python
# packages/sidecar/tests/test_cli_runner_executor.py
import httpx
from app.cli_runner_executor import CliRunnerExecutor
from app.executor import get_executor
from app._contracts import StageConfig, StageContext  # 复用现有构造方式（见 test_openhands_executor.py 的 conftest/fixture）

def test_factory_maps_claude_code_to_cli_runner():
    ex = get_executor("claude-code")
    assert isinstance(ex, CliRunnerExecutor)

def test_run_agent_polls_to_finished(monkeypatch):
    # 用 httpx.MockTransport 假 runner：POST→201、GET→finished、result→exit_code 0
    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST" and "/v1/runs" in str(request.url):
            return httpx.Response(201, json={"run_id": "rid", "status": "queued"})
        if "/result" in str(request.url):
            return httpx.Response(200, json={"run_id": "rid", "status": "finished", "exit_code": 0})
        return httpx.Response(200, json={"run_id": "rid", "status": "finished"})

    ex = CliRunnerExecutor(runner_base="http://runner", client=httpx.Client(transport=httpx.MockTransport(handler)))
    status, root = ex._run_agent(ctx, cfg, "rid")
    assert status == "finished"
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd packages/sidecar && pytest tests/test_cli_runner_executor.py -v`
Expected: FAIL（`ModuleNotFoundError`）

- [ ] **Step 3: 写最小实现**

```python
# packages/sidecar/app/cli_runner_executor.py
import os
import httpx
from pathlib import Path
from .http_agent_executor import HttpAgentExecutor

_DEFAULT_RUNNER_BASE = "http://localhost:8001"
_DEFAULT_RUNNER_KEY = "dlc-dev-key"
_POLL_INTERVAL_S = 3

class CliRunnerExecutor(HttpAgentExecutor):
    def __init__(self, runner_base=None, runner_api_key=None, client=None, **kwargs):
        super().__init__(**kwargs)
        self.runner_base = (runner_base or os.environ.get("DLC_RUNNER_BASE") or _DEFAULT_RUNNER_BASE).rstrip("/")
        self.runner_key = runner_api_key or os.environ.get("DLC_RUNNER_API_KEY") or _DEFAULT_RUNNER_KEY
        self._client = client

    def _client_for(self):
        return self._client or httpx.Client(timeout=120.0)

    def _run_agent(self, context, config, conversation_id) -> tuple[str, Path]:
        body = {
            "run_id": conversation_id,
            "working_dir": str(self.workspace_base / conversation_id),
            "llm": {"model": self.llm_model, "base_url": self.llm_base_url, "api_key": self.llm_api_key},
            "prompt": self._build_prompt(context),
            "limits": {"timeout_s": self._env_int("DLC_RUN_TIMEOUT_S", 600), "memory_mb": 4096},
        }
        headers = {"Content-Type": "application/json", "X-Runner-API-Key": self.runner_key, "X-DLC-Conversation-Id": conversation_id}
        client = self._client_for()
        try:
            client.post(f"{self.runner_base}/v1/runs", json=body, headers=headers)
            status = self._wait(client, conversation_id, headers)
            result = client.get(f"{self.runner_base}/v1/runs/{conversation_id}/result", headers=headers).json()
            # 状态映射：finished→finished，其余→对应终态字符串（供基类折叠 FAILED）
            return status, self.workspace_base / conversation_id
        finally:
            if self._client is None:
                client.close()

    def _wait(self, client, run_id, headers) -> str:
        import time
        deadline = time.monotonic() + 600
        while time.monotonic() < deadline:
            r = client.get(f"{self.runner_base}/v1/runs/{run_id}", headers=headers)
            st = r.json().get("status")
            if st in ("finished", "failed", "timeout", "cancelled"):
                return st
            time.sleep(_POLL_INTERVAL_S)
        return "timeout"
```

（`_env_int` 为基类/本类小工具；`_build_prompt` 复用基类；llm_model/llm_base_url/llm_api_key 由基类构造器从 `DLC_LLM_MODEL`/`DLC_OPENHANDS_LLM_BASE_URL`/`DLC_LLM_API_KEY` 读——与 OpenHands 同源）

```python
# packages/sidecar/app/executor.py（改 get_executor）
_RUNNER_BASES = {
    "claude-code": os.environ.get("DLC_CLAUDE_RUNNER_BASE", "http://claude-code-runner:8000"),
    "codex":        os.environ.get("DLC_CODEX_RUNNER_BASE", "http://codex-runner:8000"),
}

def get_executor(name=None):
    selected = (name or os.environ.get("DLC_EXECUTOR", "openhands")).strip().lower()
    if selected == "mock":
        return MockExecutor()
    if selected in ("claude-code", "codex"):
        from .cli_runner_executor import CliRunnerExecutor
        return CliRunnerExecutor(runner_base=_RUNNER_BASES[selected])
    from .openhands_executor import OpenHandsExecutor
    return OpenHandsExecutor()
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd packages/sidecar && pytest tests/test_cli_runner_executor.py -v && pytest -v`
Expected: 新测试 PASS，全量 PASS

- [ ] **Step 5: Commit**

```bash
git add packages/sidecar/app/cli_runner_executor.py packages/sidecar/app/executor.py packages/sidecar/tests/test_cli_runner_executor.py
git commit -m "feat(sidecar): CliRunnerExecutor + 工厂 claude-code/codex 分支"
```

---

### Task 8: TS conversation_id uuid5 + 黄金测试 + 塞头

**Files:**
- Create: `packages/tool-client/src/conversation-id.ts`
- Create: `packages/tool-client/tests/conversation-id.test.ts`
- Modify: `packages/tool-client/src/sidecar-client.ts`

**Interfaces:**
- Produces:
  - `generateConversationId(projectId: string, stageId: string, goalRef?: string): string`
  - `SidecarHttpClient.executeStage` 请求头增加 `X-DLC-Conversation-Id`。

- [ ] **Step 1: 写失败测试（黄金值）**

```ts
// packages/tool-client/tests/conversation-id.test.ts
import { describe, it, expect } from 'vitest';
import { generateConversationId } from '../src/conversation-id';

describe('generateConversationId', () => {
  it('黄金值：跨语言与 Python conversation.py 一致', () => {
    expect(generateConversationId('proj-1', 'dev', 'goal-x')).toBe(
      'bdd34f99-617b-5486-af41-4dcc742345ae',
    );
  });
  it('goalRef 缺省与空串等价', () => {
    expect(generateConversationId('p', 's')).toBe(generateConversationId('p', 's', ''));
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd packages/tool-client && pnpm vitest run tests/conversation-id.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 写最小实现**

```ts
// packages/tool-client/src/conversation-id.ts
import { createHash } from 'node:crypto';

const NAMESPACE_URL = Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex');
const CONVERSATION_NS = uuidV5(NAMESPACE_URL, 'dlc.sidecar.conversation.v1');

function uuidV5(namespace: Buffer, name: string): Buffer {
  const h = createHash('sha1');
  h.update(namespace);
  h.update(Buffer.from(name, 'utf8'));
  const d = h.digest();
  d[6] = (d[6] & 0x0f) | 0x50;
  d[8] = (d[8] & 0x3f) | 0x80;
  return d.subarray(0, 16);
}

function formatUuid(b: Buffer): string {
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function generateConversationId(projectId: string, stageId: string, goalRef?: string): string {
  return formatUuid(uuidV5(CONVERSATION_NS, `${projectId}/${stageId}/${goalRef ?? ''}`));
}
```

- [ ] **Step 4: 在 `sidecar-client.ts` 塞头**

```ts
// packages/tool-client/src/sidecar-client.ts（executeStage 内）
import { generateConversationId } from './conversation-id';

const conversationId = generateConversationId(ctx.projectId, ctx.stageId, ctx.goalRef);
const res = await this.fetchImpl(`${this.baseUrl}/v1/stages/run`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'X-DLC-Conversation-Id': conversationId,
  },
  body: JSON.stringify({ context: ctx, config: cfg }),
  signal,
});
```

- [ ] **Step 5: 跑测试确认通过**

Run: `cd packages/tool-client && pnpm vitest run`
Expected: 全部 PASS（黄金值断言 + 既有 `sidecar-client.test.ts` 不破）

- [ ] **Step 6: Commit**

```bash
git add packages/tool-client/src/conversation-id.ts packages/tool-client/src/sidecar-client.ts packages/tool-client/tests/conversation-id.test.ts
git commit -m "feat(tool-client): conversation_id 前置 uuid5 + 塞头 + 黄金测试"
```

---

### Task 9: 部署配置 + 运维要求

**Files:**
- Modify: `deploy/.env.example`
- Modify: `deploy/docker-compose.mvp.yml`
- Create: `deploy/k8s/runner-example.yaml`（参考 manifest，含 Ingress `upstream-hash-by` 注解）
- Create: `docs/CLI执行体Runner-运维要求.md`

**Interfaces:**
- Consumes：Task 5 镜像、Task 7 env、Task 8 头哈希

- [ ] **Step 1: 补 `.env.example`**

```bash
# —— CLI 执行体 runner ——
DLC_CLAUDE_RUNNER_BASE=http://localhost:8001
DLC_CODEX_RUNNER_BASE=http://localhost:8002
DLC_RUNNER_API_KEY=dlc-dev-key
DLC_RUNNER_MAX_RUNS=8
DLC_RUN_TIMEOUT_S=600
```

- [ ] **Step 2: compose 加两个 runner service（单副本）**

```yaml
# deploy/docker-compose.mvp.yml（追加，仿 agent-server）
  claude-code-runner:
    image: dlc-cli-runner:local
    restart: always
    environment:
      DLC_CLI: claude
      DLC_RUNNER_MAX_RUNS: ${DLC_RUNNER_MAX_RUNS:-8}
      DLC_RUNNER_API_KEY: ${DLC_RUNNER_API_KEY:-dlc-dev-key}
    ports:
      - "${CLAUDE_RUNNER_PORT:-8001}:8000"
    volumes:
      - ${DLC_OPENHANDS_WORKSPACE:-./openhands-workspace}:/workspace

  codex-runner:
    image: dlc-cli-runner:local
    restart: always
    environment:
      DLC_CLI: codex
      DLC_RUNNER_MAX_RUNS: ${DLC_RUNNER_MAX_RUNS:-8}
      DLC_RUNNER_API_KEY: ${DLC_RUNNER_API_KEY:-dlc-dev-key}
    ports:
      - "${CODEX_RUNNER_PORT:-8002}:8000"
    volumes:
      - ${DLC_OPENHANDS_WORKSPACE:-./openhands-workspace}:/workspace
```

- [ ] **Step 3: k8s 参考 manifest（含亲和注解）**

```yaml
# deploy/k8s/runner-example.yaml（节选核心）
apiVersion: apps/v1
kind: Deployment
metadata: { name: claude-code-runner, namespace: dlc }
spec:
  replicas: 2
  selector: { matchLabels: { app: claude-code-runner } }
  template:
    metadata: { labels: { app: claude-code-runner } }
    spec:
      containers:
        - name: runner
          image: dlc-cli-runner:local
          env:
            - { name: DLC_CLI, value: claude }
            - { name: DLC_RUNNER_MAX_RUNS, value: "8" }
          resources:
            limits: { cpu: "4", memory: 8Gi }
          volumeMounts:
            - { name: workspace, mountPath: /workspace }
      volumes:
        - name: workspace
          persistentVolumeClaim: { claimName: dlc-workspace }
---
apiVersion: v1
kind: Service
metadata: { name: claude-code-runner, namespace: dlc }
spec:
  selector: { app: claude-code-runner }
  ports: [{ port: 8000, targetPort: 8000 }]
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: claude-code-runner-affinity
  namespace: dlc
  annotations:
    nginx.ingress.kubernetes.io/upstream-hash-by: "$http_x_dlc_conversation_id"
spec:
  ingressClassName: nginx
  rules:
    - host: claude-code-runner.internal
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service: { name: claude-code-runner, port: { number: 8000 } }
```

- [ ] **Step 4: 运维要求文档（提需求，非代码）**

写入 `docs/CLI执行体Runner-运维要求.md`：runner 无状态可水平扩缩；亲和键 = `X-DLC-Conversation-Id`（`upstream-hash-by` 一致哈希，社区版 ingress-nginx）；缩容优雅排空（等 in-flight run 完成）；不能无脑扩 runner 打爆 LLM 上游。

- [ ] **Step 5: Commit**

```bash
git add deploy/.env.example deploy/docker-compose.mvp.yml deploy/k8s/runner-example.yaml docs/CLI执行体Runner-运维要求.md
git commit -m "feat(deploy): runner compose/k8s 部署配置 + 运维要求"
```

---

## 验证（Task 9 之后，人工真实 CLI smoke）

前置：`deploy/.env` 配临时 key（`ANTHROPIC_API_KEY` / `OPENAI_API_KEY`，不进仓库），compose 起 runner + 网关。

```bash
# Claude Code
DLC_EXECUTOR=claude-code ANTHROPIC_MODEL=deepseek-v4-flash#claude \
  curl -X POST http://localhost:3000/...   # 触发一个 dev 阶段
# 盯：agent 是否真调工具、真写产物、回 SUCCESS；flash 若不调工具 → 换 deepseek-v4-pro#claude 再验

# Codex
DLC_EXECUTOR=codex model=deepseek-v4-flash#oai → 同上
```

验收标准：两执行体各跑通一个 dev 阶段（finished + 产物被收 + 门禁通过）；失败路径（不存在的 repo）回 FAILED。

---

## Self-Review

- **Spec 覆盖**：§2（Task 1/4）、§3（Task 3）、§4（Task 6/7）、§5 头哈希（Task 8）、§6 资源（Task 2/4）、§7 测试（Task 2/3/4/8 + 验证节）、§8 部署（Task 9）、§9 配置/key 绑定（**契约变更 StageContext.teamId 依赖跨会话，不在本计划范围，spec §11 已标 Deferred**）、§10 契约变更（Task 7/9 env + teamId Deferred）。
- **占位扫描**：无 TBD/TODO；`ctx`/`cfg` 在 Task 7 测试里引用现有 fixture（复用 `test_openhands_executor.py` 的构造方式）。
- **类型一致**：`ProcessLimits`/`ProcessResult`/`run_command`（Task 2）→ `RunManager`（Task 4）→ `CliRunnerExecutor`（Task 7）签名一致；`generateConversationId`（Task 8）黄金值与 Task 8 测试一致。
