"""OpenHandsExecutor —— 真实 AI 执行体：经 Agent Server REST API 驱动 OpenHands agent。

架构（方案 B：Agent Server REST，2026-08-30 定案）：
- Agent Server 独立容器（Docker ``agent-canvas --backend-only``），自带 Python 3.12 + 沙箱；
- 边车（本进程）用同步 ``httpx.Client`` 调其 REST API，**不 import openhands.sdk**（边车保持 Python 3.10）；
- LLM 走 LiteLLM 抽象（``openai/deepseek-v4-flash#oai`` + ``base_url`` 指向 8787 网关的 OpenAI 兼容端点）；
- agent 用 FileEditorTool + TerminalTool 在 workspace 里真实读写文件（多步工具调用、事件流、hooks 门禁）。

REST 流程（PoC 已实测）：
  POST /api/conversations（workspace + agent{llm,tools} + initial_message + conversation_id）
  → POST /api/conversations/{id}/run
  → 轮询 GET /api/conversations/{id} 的 execution_status
  → GET /api/conversations/{id}/agent_final_response + 收 workspace 产物文件

鉴权：``X-Session-API-Key`` 头（Agent Server 侧 ``OH_SESSION_API_KEYS_0``）。

配置（构造参数优先，其次环境变量）：
- ``agent_server_base``   ← ``DLC_OPENHANDS_BASE``        （默认 http://localhost:8080）
- ``session_api_key``     ← ``DLC_OPENHANDS_API_KEY``     （默认 dlc-dev-key）
- ``llm_model``           ← ``DLC_LLM_MODEL``             （默认 openai/deepseek-v4-flash#oai）
- ``llm_base_url``        ← ``DLC_OPENHANDS_LLM_BASE_URL``（默认 http://host.docker.internal:8787/v1，容器内访问宿主网关）
- ``llm_api_key``         ← ``DLC_LLM_API_KEY``
- ``workspace_base``      ← ``DLC_OPENHANDS_WORKSPACE``   （宿主 workspace 根，挂载到 Agent Server 容器 /workspace）

AT-4：不自建锁、不持有跨请求共享状态；AT-6：业务状态 SUCCESS/FAILED 由路由映射 200。
"""

from __future__ import annotations

import hashlib
import logging
import os
import time
from datetime import datetime, timezone
from pathlib import Path

import httpx

from ._contracts import (
    ArtifactRef,
    Failure,
    MetaHeader,
    Metrics,
    StageConfig,
    StageContext,
    StageResult,
    Status1,
    Type,
)
from .executor import StageExecutor

logger = logging.getLogger(__name__)

_DEFAULT_AGENT_SERVER = "http://localhost:8080"
_DEFAULT_SESSION_KEY = "dlc-dev-key"
_DEFAULT_LLM_MODEL = "openai/deepseek-v4-pro#oai"  # pro：tool calling 正常；flash 会幻觉不调工具（PoC 实证）
_DEFAULT_LLM_BASE_URL = "http://host.docker.internal:8787/v1"
_DEFAULT_WORKSPACE = "openhands-workspace"
_POLL_INTERVAL_S = 3
_MAX_WAIT_S = 600

# stageId → 一句中文阶段任务（给 agent 的指令，与 LlmExecutor 的 _STAGE_TASKS 一致）。
_STAGE_TASKS = {
    "prepare": "准备/范围界定：起草项目 Backlog、假设清单与风险登记。",
    "req": "需求分析：将业务简报转化为结构化需求文档，并给出可验证的验收标准。",
    "arch": "架构设计：给出总体架构方案与关键 ADR（架构决策记录）。",
    "test-prep": "测试策略：制定测试策略、测试范围与入口/出口标准。",
    "test-case": "测试用例：为需求与设计编写测试用例集（含预期结果）。",
    "dev": "代码实现：按需求与架构实现代码（附关键实现说明）。",
    "test": "测试执行：执行测试并产出测试结果报告（通过/失败/覆盖率）。",
    "cicd": "CI/CD：编写或诊断 CI/CD 流水线配置。",
    "doc": "文档：编写阶段文档（技术规格/说明）。",
}
_FALLBACK_TASK = "阶段产物生成：按 SDLC 阶段语义在 workspace 中完成实际工作。"
_CODE_STAGES = ("dev", "test", "cicd")

# agent 工具（真实读写文件 + bash）。注意用 Agent Server 的**注册名**（小写 file_editor/terminal），
# 不是类名（FileEditorTool/TerminalTool 会报 "ToolDefinition is not registered"）。
_DEFAULT_TOOLS = [
    {"name": "file_editor", "params": {}},
    {"name": "terminal", "params": {}},
]


class OpenHandsError(Exception):
    """Agent Server 返回非 2xx / 响应不可解析（折叠为契约 FAILED，不穿透路由）。"""


class OpenHandsExecutor(StageExecutor):
    """经 Agent Server REST API 驱动 OpenHands agent 完成一个阶段。"""

    def __init__(
        self,
        agent_server_base: str | None = None,
        session_api_key: str | None = None,
        llm_model: str | None = None,
        llm_base_url: str | None = None,
        llm_api_key: str | None = None,
        workspace_base: str | os.PathLike | None = None,
        client: httpx.Client | None = None,
    ) -> None:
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
        self.llm_model = llm_model or os.environ.get("DLC_LLM_MODEL") or _DEFAULT_LLM_MODEL
        self.llm_base_url = (
            llm_base_url
            or os.environ.get("DLC_OPENHANDS_LLM_BASE_URL")
            or _DEFAULT_LLM_BASE_URL
        )
        # token 只从构造参数/env 读取；None 时 execute 直接 FAILED（不发起调用）。
        self.llm_api_key = (
            llm_api_key if llm_api_key is not None else os.environ.get("DLC_LLM_API_KEY")
        )
        self.workspace_base = Path(
            workspace_base
            or os.environ.get("DLC_OPENHANDS_WORKSPACE")
            or _DEFAULT_WORKSPACE
        )
        self._client = client  # 测试注入点

    # ------------------------------------------------------------------
    # StageExecutor.execute（同步）
    # ------------------------------------------------------------------

    def execute(
        self,
        context: StageContext,
        config: StageConfig,
        conversation_id: str,
    ) -> StageResult:
        started = time.monotonic()
        if not self.llm_api_key:
            return self._failure("DLC_LLM_API_KEY 未配置，无法调用 LLM", started)

        prompt = self._build_prompt(context)
        workspace_dir = self._ensure_workspace(context.projectId, conversation_id)
        try:
            cid = self._create_conversation(conversation_id, prompt, workspace_dir)
            self._run(cid)
            status = self._wait(cid)
        except (OpenHandsError, httpx.HTTPError) as exc:
            return self._failure(f"OpenHands 调用失败：{type(exc).__name__}: {str(exc)[:300]}", started)

        if status not in ("finished", "completed"):
            return self._failure(f"OpenHands agent 未完成（execution_status={status}）", started)

        artifacts = self._collect_artifacts(context, workspace_dir, conversation_id)
        duration_ms = int((time.monotonic() - started) * 1000)
        return StageResult(
            status=Status1.SUCCESS,
            artifacts=artifacts,
            metrics=Metrics(tokens=0, durationMs=duration_ms, retries=0),
        )

    # ------------------------------------------------------------------
    # REST 调用
    # ------------------------------------------------------------------

    def _client_for(self) -> httpx.Client:
        if self._client is not None:
            return self._client
        return httpx.Client(timeout=120.0)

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
            "workspace": {"working_dir": f"/workspace/{conversation_id}", "kind": "LocalWorkspace"},
            "agent": {
                "kind": "Agent",
                "llm": {
                    "model": self.llm_model,
                    "api_key": self.llm_api_key,
                    "base_url": self.llm_base_url,
                },
                "tools": _DEFAULT_TOOLS,
            },
            "initial_message": {
                "role": "user",
                "content": [{"type": "text", "text": prompt}],
            },
            "max_iterations": 40,
        }
        client = self._client_for()
        try:
            resp = client.post(f"{self.base_url}/api/conversations", json=body, headers=self._headers())
        finally:
            if self._client is None:
                client.close()
        if resp.status_code not in (200, 201):
            raise OpenHandsError(f"创建 conversation 失败 HTTP {resp.status_code}: {resp.text[:200]}")
        data = resp.json()
        cid = data.get("conversation_id") or data.get("id")
        if not cid:
            raise OpenHandsError(f"创建 conversation 响应无 id: {str(data)[:200]}")
        return cid

    def _run(self, cid: str) -> None:
        client = self._client_for()
        try:
            resp = client.post(f"{self.base_url}/api/conversations/{cid}/run", headers=self._headers())
        finally:
            if self._client is None:
                client.close()
        if resp.status_code not in (200, 409):  # 409 = 已在运行，视为已触发
            raise OpenHandsError(f"run 失败 HTTP {resp.status_code}: {resp.text[:200]}")

    def _wait(self, cid: str) -> str:
        deadline = time.monotonic() + _MAX_WAIT_S
        while time.monotonic() < deadline:
            client = self._client_for()
            try:
                resp = client.get(f"{self.base_url}/api/conversations/{cid}", headers=self._headers())
            finally:
                if self._client is None:
                    client.close()
            if resp.status_code != 200:
                raise OpenHandsError(f"查询 conversation 失败 HTTP {resp.status_code}")
            status = resp.json().get("execution_status", "idle")
            if status in ("finished", "completed", "stopped", "error", "idle"):
                if status == "idle":
                    time.sleep(_POLL_INTERVAL_S)
                    continue
                return status
            time.sleep(_POLL_INTERVAL_S)
        raise OpenHandsError(f"等待 agent 完成超时（>{_MAX_WAIT_S}s）")

    # ------------------------------------------------------------------
    # prompt / workspace / 产物
    # ------------------------------------------------------------------

    def _build_prompt(self, context: StageContext) -> str:
        stage_value = context.stageId.value
        task = _STAGE_TASKS.get(stage_value, _FALLBACK_TASK)
        upstream = (
            "、".join(f"{a.stage}@{a.version}" for a in context.stageInputs)
            or "（无上游产物）"
        )
        goal = context.goalRef or "（未指定）"
        return (
            f"你是 SDLC 平台的「{stage_value}」阶段 AI agent。\n\n"
            f"【阶段任务】\n{task}\n\n"
            f"【项目】\n{context.projectId}\n\n"
            f"【目标引用】\n{goal}\n\n"
            f"【上游产物】\n{upstream}\n\n"
            "【执行要求】\n"
            "在当前 workspace 目录中真实完成该阶段的实际工作：创建/编辑产物文件，"
            "用 TerminalTool 执行必要的命令验证，完成后不要删除产物。"
        )

    def _ensure_workspace(self, project_id: str, conversation_id: str) -> Path:
        """宿主侧 workspace 目录（挂载到 Agent Server 容器 /workspace/{conversation_id}）。"""
        d = self.workspace_base / conversation_id
        d.mkdir(parents=True, exist_ok=True)
        return d

    def _collect_artifacts(
        self, context: StageContext, workspace_dir: Path, conversation_id: str
    ) -> list[ArtifactRef]:
        """收 workspace 里 agent 产出的文件（排除 .git 等元数据），组装 ArtifactRef。"""
        stage_value = context.stageId.value
        artifacts: list[ArtifactRef] = []
        for path in sorted(workspace_dir.rglob("*")):
            if not path.is_file():
                continue
            rel = path.relative_to(workspace_dir)
            if rel.parts and rel.parts[0] == ".git":
                continue
            # 过滤编译缓存/隐藏文件/字节码（agent 跑测试产生的垃圾，非产物）
            if any(part == "__pycache__" or part.startswith(".") for part in rel.parts):
                continue
            if path.suffix in (".pyc", ".pyo"):
                continue
            content = path.read_bytes()
            digest = hashlib.sha256(content).hexdigest()
            is_code = stage_value in _CODE_STAGES
            artifacts.append(
                ArtifactRef(
                    artifactId=f"openhands-{stage_value}-{digest[:12]}",
                    type=Type.CODE if is_code else Type.DOC,
                    stage=stage_value,
                    version="v1",
                    uri=str(rel),
                    checksum=digest,
                    producedBy="sidecar:openhands-executor",
                    metaHeader=MetaHeader(
                        type="code" if is_code else "doc",
                        stage=stage_value,
                        generated_at=datetime.now(timezone.utc),
                        contractVersion="0.1.0",
                        based_on={
                            "projectId": context.projectId,
                            "goalRef": context.goalRef or "",
                            "conversationId": conversation_id,
                        },
                    ),
                )
            )
        return artifacts

    def _failure(self, reason: str, started: float) -> StageResult:
        duration_ms = int((time.monotonic() - started) * 1000)
        logger.warning("OpenHandsExecutor FAILED: %s", reason)
        return StageResult(
            status=Status1.FAILED,
            artifacts=[],
            failure=Failure(code="OPENHANDS_FAILED", reason=reason, retryable=True),
            metrics=Metrics(tokens=0, durationMs=duration_ms, retries=0),
        )
