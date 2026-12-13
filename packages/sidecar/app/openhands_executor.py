"""OpenHandsExecutor —— 真实 AI 执行体：经 Agent Server REST API 驱动 OpenHands agent。

架构（方案 B：Agent Server REST，2026-08-30 定案）：
- Agent Server 独立容器（Docker ``agent-canvas --backend-only``），自带 Python 3.12 + 沙箱；
- 边车（本进程）用同步 ``httpx.Client`` 调其 REST API，**不 import openhands.sdk**（边车保持 Python 3.10）；
- LLM 走 LiteLLM 抽象（``openai/deepseek-v4-pro#oai`` + ``base_url`` 指向 LLM 网关的 OpenAI 兼容端点）；
- agent 用 FileEditorTool + TerminalTool 在 workspace 里真实读写文件（多步工具调用、事件流、hooks 门禁）。

REST 流程（PoC 已实测）：
  POST /api/conversations（workspace + agent{llm,tools} + initial_message + conversation_id）
  → POST /api/conversations/{id}/run
  → 轮询 GET /api/conversations/{id} 的 execution_status
  → GET /api/conversations/{id}/agent_final_response + 收 workspace 产物文件

鉴权：``X-Session-API-Key`` 头（Agent Server 侧 ``OH_SESSION_API_KEYS_0``）。

配置（构造参数优先，其次环境变量）：
- ``agent_server_base``   ← ``DLC_OPENHANDS_BASE``        （默认 http://localhost:18081）
- ``session_api_key``     ← ``DLC_OPENHANDS_API_KEY``     （默认 dlc-dev-key）
- 通用 llm/工作区配置（``llm_*`` / ``workspace_base`` / ``read_only`` / ``sandbox_root``）
  由基类 :class:`~app.http_agent_executor.HttpAgentExecutor` 承接。

本类仅保留 OpenHands 特有部分：Agent Server 常量、``_headers``、
``_create_conversation``/``_run``/``_wait``，以及 ``_run_agent``
（create/run/wait 并返回终态）。workspace 准备 / prompt 组装 / 产物收集 / CI 构建 /
git commit 等通用流程在基类。
"""

from __future__ import annotations

import logging
import os
import time
from datetime import datetime, timezone
from pathlib import Path

import httpx

from .agent_trace import append_trace
from .cancellation import is_cancel_requested
from .http_agent_executor import (
    HttpAgentExecutor,
    OpenHandsError,
    _ARCHIVE_COMMIT_MSG,
    _STAGE_TASKS,
)
from .ci_build import run_build  # noqa: F401  # 测试 monkeypatch 目标（app.openhands_executor.run_build）

logger = logging.getLogger(__name__)

_DEFAULT_AGENT_SERVER = "http://localhost:18081"
_DEFAULT_SESSION_KEY = "dlc-dev-key"
_POLL_INTERVAL_S = 3
# AI 单阶段（OpenHands agent 多轮工具调用）常超 10 分钟；与 Temporal activity（30m）
# 及 worker→sidecar 长超时（2000s）对齐，避免 agent 尚未跑完就被 _wait 掐断。
_MAX_WAIT_S = 1800

# agent 工具（真实读写文件 + bash）。注意用 Agent Server 的**注册名**（小写 file_editor/terminal），
# 不是类名（FileEditorTool/TerminalTool 会报 "ToolDefinition is not registered"）。
_DEFAULT_TOOLS = [
    {"name": "file_editor", "params": {}},
    {"name": "terminal", "params": {}},
]


class OpenHandsExecutor(HttpAgentExecutor):
    """经 Agent Server REST API 驱动 OpenHands agent 完成一个阶段。

    通用流程（workspace / prompt / 产物收集 / CI / git commit）在基类
    :class:`HttpAgentExecutor`；本类实现 ``_run_agent``（create/run/wait）。
    """

    def __init__(
        self,
        agent_server_base: str | None = None,
        session_api_key: str | None = None,
        llm_model: str | None = None,
        llm_base_url: str | None = None,
        llm_api_key: str | None = None,
        llm_retries: int | None = None,
        retry_base_delay_s: float | None = None,
        workspace_base: str | os.PathLike | None = None,
        sandbox_root: str | os.PathLike | None = None,
        read_only: bool | None = None,
        traces_dir: str | os.PathLike | None = None,
        client: httpx.Client | None = None,
    ) -> None:
        super().__init__(
            llm_model=llm_model,
            llm_base_url=llm_base_url,
            llm_api_key=llm_api_key,
            llm_retries=llm_retries,
            retry_base_delay_s=retry_base_delay_s,
            workspace_base=workspace_base,
            sandbox_root=sandbox_root,
            read_only=read_only,
            traces_dir=traces_dir,
            client=client,
        )
        self.base_url = (
            agent_server_base
            or os.environ.get("DLC_OPENHANDS_BASE")
            or _DEFAULT_AGENT_SERVER
        ).rstrip("/")
        self.session_key = (
            session_api_key
            or os.environ.get("DLC_OPENHANDS_API_KEY")
            or _DEFAULT_SESSION_KEY
        )

    # ------------------------------------------------------------------
    # 抽象实现：create conversation + run + wait → 终态
    # ------------------------------------------------------------------

    def _run_agent(
        self, conversation_id: str, prompt: str, workspace_dir: Path
    ) -> str:
        cid = self._create_conversation(conversation_id, prompt, workspace_dir)
        self._run(cid)
        return self._wait(cid)

    def _headers(self) -> dict[str, str]:
        return {
            "Content-Type": "application/json",
            "X-Session-API-Key": self.session_key,
        }

    def _create_conversation(
        self, conversation_id: str, prompt: str, workspace_dir: Path
    ) -> str:
        """POST /api/conversations → conversation id（服务器生成，或复用传入的 conversation_id）。"""
        body = {
            "conversation_id": conversation_id,
            "workspace": {"working_dir": f"/workspace/{workspace_dir.name}", "kind": "LocalWorkspace"},
            "agent": {
                "kind": "Agent",
                "llm": {
                    "model": self.llm_model,
                    "api_key": self.llm_api_key,
                    "base_url": self.llm_base_url,
                    # token 真源前置：OpenHands 按 usage_id 记账（LLM(usage_id=...)），
                    # 用平台 conversation_id（= projectId/stageId/goalRef）关联，网关/OpenHands
                    # 侧按此键出账单可回写团队归因。
                    "usage_id": conversation_id,
                },
                "tools": _DEFAULT_TOOLS,
            },
            "initial_message": {
                "role": "user",
                "content": [{"type": "text", "text": prompt}],
            },
            # 正常 agent 几步内即 finish；撞到上限 = 空转/循环信号，不应靠无限放大轮次掩盖。
            "max_iterations": 40,
        }
        # Phase 4：429/5xx/连接错误经 _request 指数退避重试后再判定失败。
        resp = self._request(
            "POST", f"{self.base_url}/api/conversations", json=body, headers=self._headers()
        )
        if resp.status_code not in (200, 201):
            raise OpenHandsError(f"创建 conversation 失败 HTTP {resp.status_code}: {resp.text[:200]}")
        data = resp.json()
        cid = data.get("conversation_id") or data.get("id")
        if not cid:
            raise OpenHandsError(f"创建 conversation 响应无 id: {str(data)[:200]}")
        return cid

    def _run(self, cid: str) -> None:
        resp = self._request(
            "POST", f"{self.base_url}/api/conversations/{cid}/run", headers=self._headers()
        )
        if resp.status_code not in (200, 409):  # 409 = 已在运行，视为已触发
            raise OpenHandsError(f"run 失败 HTTP {resp.status_code}: {resp.text[:200]}")

    def _best_effort_stop(self, cid: str) -> None:
        """请求停止 conversation；失败不抛（取消是止损路径，远端不支持也要本地收口）。"""
        try:
            self._request(
                "POST", f"{self.base_url}/api/conversations/{cid}/stop", headers=self._headers()
            )
        except Exception:  # noqa: BLE001 - 尽力而为
            pass

    def _wait(self, cid: str) -> str:
        deadline = time.monotonic() + _MAX_WAIT_S
        while time.monotonic() < deadline:
            # ADR-015 P0：已要求取消 → 尽力停远端 conversation 并立刻收口，不再等它跑完。
            if is_cancel_requested(cid):
                self._best_effort_stop(cid)
                return "cancelled"
            resp = self._request(
                "GET", f"{self.base_url}/api/conversations/{cid}", headers=self._headers()
            )
            if resp.status_code != 200:
                # HTTP 状态错误：带响应体摘要抛 OpenHandsError（底层错误透传——
                # 不吞掉服务端给的具体信息），由基类 execute 折叠 FAILED 时进 reason。
                raise OpenHandsError(
                    f"查询 conversation 失败 HTTP {resp.status_code}: {resp.text[:200]}"
                )
            body = resp.json()
            status = body.get("execution_status", "idle")
            # 弱观测/日志：每次轮询把 conversation 完整响应追加到本地 JSONL
            # （旁路，写失败不阻断）。这是「LLM 级过程日志」的落点——若 agent-canvas
            # 响应含事件/轨迹字段会一并保留；完整 per-step 事件流（/events/search）
            # 为后续增强点，接入后仍在同一文件续写。
            append_trace(
                self.traces_dir,
                cid,
                {
                    "type": "conversation_poll",
                    "conversation_id": cid,
                    "execution_status": status,
                    "raw": body,
                    "timestamp": datetime.now(timezone.utc).isoformat(),
                },
            )
            if status in ("finished", "completed", "stopped", "error", "idle"):
                if status == "idle":
                    time.sleep(_POLL_INTERVAL_S)
                    continue
                append_trace(
                    self.traces_dir,
                    cid,
                    {
                        "type": "conversation_terminal",
                        "conversation_id": cid,
                        "execution_status": status,
                        "elapsed_s": round(time.monotonic() - (deadline - _MAX_WAIT_S), 3),
                        "timestamp": datetime.now(timezone.utc).isoformat(),
                    },
                )
                return status
            time.sleep(_POLL_INTERVAL_S)
        raise OpenHandsError(f"等待 agent 完成超时（>{_MAX_WAIT_S}s）")
