"""CliRunnerExecutor —— 经 HTTP 调用 runner 服务驱动 claude-code / codex 执行体。

与 OpenHandsExecutor 同源：通用流程（workspace / prompt / 产物收集 / CI / git commit）
由基类 :class:`~app.http_agent_executor.HttpAgentExecutor` 统一编排，本类仅实现
``_run_agent``（POST /v1/runs → 轮询 GET /v1/runs/{run_id} 至终态，返回终态字符串）。

配置（构造参数优先，其次环境变量）：
- ``runner_base``  ← ``DLC_RUNNER_BASE``  （默认 http://localhost:8001）
- ``runner_api_key`` ← ``DLC_RUNNER_API_KEY``（默认 dlc-dev-key）
- 通用 llm/工作区配置（``llm_*`` / ``workspace_base`` / ``read_only`` / ``sandbox_root``）
  由基类承接。

runner 端终态：finished/failed/timeout/cancelled；非 finished/completed 由基类 execute
折叠为契约 FAILED。轮询超时（>600s）返回 "timeout"（同样折叠 FAILED）。
"""

from __future__ import annotations

import json
import logging
import os
import time
from pathlib import Path

import httpx

from .cancellation import is_cancel_requested
from .http_agent_executor import HttpAgentExecutor, OpenHandsError

logger = logging.getLogger(__name__)

_DEFAULT_RUNNER_BASE = "http://localhost:8001"
_DEFAULT_RUNNER_KEY = "dlc-dev-key"
_POLL_INTERVAL_S = 3
# 单 run 墙钟超时（与 runner 侧一致）：真实 agent run（模型思考 + 工具循环）常超 10min，
# 600s 太短（smoke 实测 develop 阶段 claude 写了完整项目仍超时）。
_TIMEOUT_ENV = "DLC_RUN_TIMEOUT_S"
_DEFAULT_TIMEOUT_S = 1800


def _read_run_timeout_s() -> int:
    """读 ``DLC_RUN_TIMEOUT_S``（缺省 1800s）；非法值回退默认。"""
    try:
        return max(int(os.environ.get(_TIMEOUT_ENV, str(_DEFAULT_TIMEOUT_S))), 60)
    except ValueError:
        return _DEFAULT_TIMEOUT_S


class CliRunnerExecutor(HttpAgentExecutor):
    """经 HTTP 调用 runner 服务驱动 claude-code / codex agent 完成一个阶段。

    通用流程在基类 :class:`HttpAgentExecutor`；本类实现 ``_run_agent``
    （POST /v1/runs → 轮询 GET /v1/runs/{run_id} → 返回终态）。
    """

    executor_name = "cli-runner"

    def __init__(
        self,
        runner_base: str | None = None,
        runner_api_key: str | None = None,
        client: httpx.Client | None = None,
        **kwargs,
    ) -> None:
        super().__init__(client=client, **kwargs)
        self.runner_base = (
            runner_base
            or os.environ.get("DLC_RUNNER_BASE")
            or _DEFAULT_RUNNER_BASE
        ).rstrip("/")
        self.runner_key = (
            runner_api_key
            or os.environ.get("DLC_RUNNER_API_KEY")
            or _DEFAULT_RUNNER_KEY
        )

    # ------------------------------------------------------------------
    # 抽象实现：POST /v1/runs + 轮询 GET /v1/runs/{run_id} → 终态
    # ------------------------------------------------------------------

    def _run_agent(
        self, conversation_id: str, prompt: str, workspace_dir: Path
    ) -> str:
        timeout_s = _read_run_timeout_s()
        body = {
            "run_id": conversation_id,
            # C1：runner 容器内工作路径 = /workspace/{conversation_id}
            # （host ./openhands-workspace 挂到 runner 容器 /workspace，与 OpenHandsExecutor 对齐）。
            "working_dir": f"/workspace/{workspace_dir.name}",
            "llm": {
                "model": self.llm_model,
                "base_url": self.llm_base_url,
                "api_key": self.llm_api_key,
            },
            "prompt": prompt,
            "limits": {"timeout_s": timeout_s, "memory_mb": 4096},
        }
        headers = self._headers(conversation_id)
        # Phase 4：429/5xx/连接错误经 _request 指数退避重试后再判定失败。
        resp = self._request(
            "POST", f"{self.runner_base}/v1/runs", json=body, headers=headers
        )
        if resp.status_code not in (200, 201):
            raise OpenHandsError(
                f"创建 run 失败 HTTP {resp.status_code}: {resp.text[:200]}"
            )
        return self._wait(conversation_id, headers)

    def _best_effort_cancel(self, run_id: str, headers: dict[str, str]) -> None:
        """向 runner 请求停止该 run；失败不抛（取消是止损路径，不能因远端不支持而阻断收口）。"""
        try:
            self._request("POST", f"{self.runner_base}/v1/runs/{run_id}/cancel", headers=headers)
        except Exception:  # noqa: BLE001 - 尽力而为，任何异常都不影响本地收口
            pass

    def _headers(self, conversation_id: str) -> dict[str, str]:
        return {
            "Content-Type": "application/json",
            "X-Runner-API-Key": self.runner_key,
            "X-DLC-Conversation-Id": conversation_id,
        }

    def _wait(self, run_id: str, headers: dict[str, str]) -> str:
        # 轮询窗口 = runner 超时 + 60s 余量：让 runner 侧超时先触发（返回 timeout 终态），
        # sidecar 能看到终态而非自己先放弃。
        deadline = time.monotonic() + _read_run_timeout_s() + 60
        while time.monotonic() < deadline:
            # ADR-015 P0：编排层取消后不要再等——先把远端 run 停掉（尽力而为），
            # 立刻返回 cancelled，让侧车的 in-flight 槽位与配额尽早释放。
            if is_cancel_requested(run_id):
                self._best_effort_cancel(run_id, headers)
                return "cancelled"
            resp = self._request(
                "GET", f"{self.runner_base}/v1/runs/{run_id}", headers=headers
            )
            if resp.status_code != 200:
                raise OpenHandsError(
                    f"查询 run 失败 HTTP {resp.status_code}: {resp.text[:200]}"
                )
            try:
                data = resp.json()
            except (ValueError, json.JSONDecodeError) as exc:
                raise OpenHandsError(f"查询 run 响应非 JSON: {exc}") from exc
            status = data.get("status")
            if status in ("finished", "failed", "timeout", "cancelled"):
                return status
            time.sleep(_POLL_INTERVAL_S)
        return "timeout"
