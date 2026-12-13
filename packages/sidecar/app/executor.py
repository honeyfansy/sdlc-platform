"""StageExecutor 抽象与实现（M-TOOL-01）。

- :class:`StageExecutor` —— 执行器抽象（构造器注入点）。
- :class:`OpenHandsExecutor` —— **默认真 AI 执行体**（``app/openhands_executor.py``）：
  经 Agent Server REST 驱动 OpenHands agent（沙箱 + 多步工具 + 事件流 + hooks 门禁）。
  ``DLC_EXECUTOR`` 缺省即 ``openhands`` —— 真 AI 是默认执行体。
- :class:`MockExecutor` —— 确定性产出（无外部依赖），**仅测试/CI 用**：
  显式 ``DLC_EXECUTOR=mock`` 才启用。

测试接缝：
- ``DLC_EXECUTOR=mock|openhands`` —— 选择执行器（**默认 openhands**：默认真 AI（OpenHands），
  mock 仅显式 ``DLC_EXECUTOR=mock`` 启用，供测试/CI），也可 ``get_executor(name)`` 显式传入覆盖。
- ``DLC_MOCK_RESULT_STATUS`` —— 覆盖 Mock 结果状态
  （SUCCESS/FAILED/GATE_BLOCKED/NEEDS_REVIEW），用于集成验证 AT-6
  （四值业务状态 HTTP 一律 200）。
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
from abc import ABC, abstractmethod
from datetime import datetime, timedelta, timezone
from typing import Callable

from ._contracts import (
    ArtifactRef,
    Decision,
    DecidedBy,
    Failure,
    GateReport,
    L21,
    MetaHeader,
    Metrics,
    StageConfig,
    StageContext,
    StageResult,
    Status1,
    Type,
)

logger = logging.getLogger(__name__)

_EXECUTOR_ENV = "DLC_EXECUTOR"
_MOCK_STATUS_ENV = "DLC_MOCK_RESULT_STATUS"

# Mock 确定性时间基准：generated_at 由输入摘要推导，保证同请求两次产出完全一致。
_EPOCH = datetime(2025, 1, 1, tzinfo=timezone.utc)
_YEAR_SECONDS = 365 * 24 * 3600


def _canonical_key(
    context: StageContext, config: StageConfig, conversation_id: str
) -> str:
    """把 (context, config, conversationId) 规范序列化为确定性摘要输入。"""
    payload = {
        "projectId": context.projectId,
        "stageId": context.stageId.value,
        "goalRef": context.goalRef,
        "traceId": context.traceId,
        "stageInputs": [a.artifactId for a in context.stageInputs],
        "templateRef": config.templateRef.id,
        "templateVersion": config.templateRef.version,
        "promptRef": config.promptRef,
        "conversationId": conversation_id,
    }
    return json.dumps(payload, sort_keys=True, separators=(",", ":"))


class StageExecutor(ABC):
    """阶段执行器抽象：输入 StageContext + StageConfig，输出契约 StageResult。

    conversation_id 由路由层按 uuid5 确定性推导后注入（幂等/续跑锚点），
    执行器不自行生成会话标识（AT-4：边车不自建锁/不持有跨请求状态）。
    """

    @abstractmethod
    def execute(
        self,
        context: StageContext,
        config: StageConfig,
        conversation_id: str,
        *,
        retrieval_allowed: bool = True,
    ) -> StageResult:
        """执行一个阶段，返回契约 StageResult（status 四值：SUCCESS/FAILED/GATE_BLOCKED/NEEDS_REVIEW）。"""


class MockExecutor(StageExecutor):
    """确定性 Mock 执行器（MVP）。

    产出完全由输入摘要（sha256）决定：相同请求 → 相同 artifacts/metrics/generated_at，
    无任何随机性与外部调用。状态默认 SUCCESS，可用 ``DLC_MOCK_RESULT_STATUS`` 覆盖，
    以便在集成阶段验证四个业务状态的 HTTP 映射（AT-6）。
    """

    def execute(
        self,
        context: StageContext,
        config: StageConfig,
        conversation_id: str,
        *,
        retrieval_allowed: bool = True,
    ) -> StageResult:
        digest = hashlib.sha256(
            _canonical_key(context, config, conversation_id).encode("utf-8")
        ).hexdigest()
        status = self._resolve_status()
        metrics = self._metrics(digest)

        if status == Status1.SUCCESS:
            return StageResult(
                status=Status1.SUCCESS,
                artifacts=self._artifacts(context, conversation_id, digest),
                metrics=metrics,
            )
        if status == Status1.FAILED:
            return StageResult(
                status=Status1.FAILED,
                artifacts=[],
                failure=Failure(
                    code="MOCK_EXEC_FAILED",
                    reason="Mock 执行器模拟执行失败（DLC_MOCK_RESULT_STATUS=FAILED，供集成验证 AT-6）",
                    retryable=True,
                ),
                metrics=metrics,
            )
        # GATE_BLOCKED / NEEDS_REVIEW：门禁拦截与执行失败严格分离（QC-05），
        # 不携带 failure；GATE_BLOCKED → decision=block，NEEDS_REVIEW → decision=flag。
        return StageResult(
            status=status,
            artifacts=[],
            gateReport=self._gate_report(status),
            metrics=metrics,
        )

    # -- 内部构造 -----------------------------------------------------------

    def _resolve_status(self) -> Status1:
        raw = os.environ.get(_MOCK_STATUS_ENV, "SUCCESS").strip().upper()
        try:
            return Status1(raw)
        except ValueError:
            logger.warning(
                "忽略非法 %s=%r，回退 SUCCESS", _MOCK_STATUS_ENV, raw
            )
            return Status1.SUCCESS

    def _metrics(self, digest: str) -> Metrics:
        return Metrics(
            tokens=int(digest[0:8], 16) % 5000,
            durationMs=1 + (int(digest[8:12], 16) % 500),
            retries=0,
        )

    def _generated_at(self, digest: str) -> datetime:
        return _EPOCH + timedelta(seconds=int(digest[12:18], 16) % _YEAR_SECONDS)

    def _artifacts(
        self, context: StageContext, conversation_id: str, digest: str
    ) -> list[ArtifactRef]:
        short = digest[:12]
        stage_value = context.stageId.value
        is_code = stage_value in ("develop", "test")
        return [
            ArtifactRef(
                artifactId=f"mock-{stage_value}-{short}",
                type=Type.CODE if is_code else Type.DOC,
                stage=stage_value,
                version="v1",
                uri=f"mock://artifacts/{context.projectId}/{stage_value}/{short}",
                checksum=digest,  # sha256 hexdigest = 64 个 [a-f0-9]，满足 checksum pattern
                producedBy="sidecar:mock-executor",
                metaHeader=MetaHeader(
                    type="code" if is_code else "document",
                    stage=stage_value,
                    generated_at=self._generated_at(digest),
                    contractVersion="v1",
                    based_on={
                        "projectId": context.projectId,
                        "goalRef": context.goalRef or "",
                        "conversationId": conversation_id,
                    },
                ),
            )
        ]

    def _gate_report(self, status: Status1) -> GateReport:
        if status == Status1.GATE_BLOCKED:
            return GateReport(
                decision=Decision.BLOCK,
                decidedBy=DecidedBy.L2,
                l2=L21(
                    passed=False,
                    violations=["mock-gate: block（DLC_MOCK_RESULT_STATUS=GATE_BLOCKED）"],
                ),
            )
        # NEEDS_REVIEW
        return GateReport(
            decision=Decision.FLAG,
            decidedBy=DecidedBy.L3,
        )


# ----------------------------------------------------------------------
# 执行体注册表（插件化 #1）：新执行体只需 register_executor(name, factory)，
# 无需改 get_executor 的 if/elif；工厂延迟 import，避免循环引用。
# ----------------------------------------------------------------------

_EXECUTOR_REGISTRY: dict[str, Callable[[], StageExecutor]] = {}


class ExecParams:
    """逐请求执行参数（Agent Profile 解析结果的最小载体）。

    MVP：``agent_id`` = 执行体、``model_id`` = 模型；base_url/api_key 仍全局 env（单网关）。
    P1 再扩 gateway（baseUrl/apiKeyRef）支持多网关。
    """

    def __init__(self, agent_id: str | None = None, model_id: str | None = None) -> None:
        self.agent_id = (agent_id or "").strip().lower() or None
        self.model_id = (model_id or "").strip() or None


def register_executor(name: str, factory: Callable[[], StageExecutor]) -> None:
    """注册一个执行体工厂（按名字，小写归一）。同名后注册覆盖（供测试/扩展）。"""
    _EXECUTOR_REGISTRY[name.strip().lower()] = factory


def _make_openhands() -> StageExecutor:
    from .openhands_executor import OpenHandsExecutor

    return OpenHandsExecutor()


def _make_claude_code() -> StageExecutor:
    from .cli_runner_executor import CliRunnerExecutor

    return CliRunnerExecutor(
        runner_base=os.environ.get("DLC_CLAUDE_RUNNER_BASE", "http://claude-code-runner:8000")
    )


def _make_codex() -> StageExecutor:
    from .cli_runner_executor import CliRunnerExecutor

    return CliRunnerExecutor(
        runner_base=os.environ.get("DLC_CODEX_RUNNER_BASE", "http://codex-runner:8000")
    )


# 内置默认集合（保持与改造前一致的选择语义）。
register_executor("mock", MockExecutor)
register_executor("openhands", _make_openhands)
register_executor("claude-code", _make_claude_code)
register_executor("codex", _make_codex)


def get_executor(
    name: str | None = None,
    exec_params: ExecParams | None = None,
) -> StageExecutor:
    """执行器工厂：``DLC_EXECUTOR`` / ``exec_params.agent_id`` 选择注册表中的执行体
    （**默认 openhands —— 默认真 AI**）。

    ``name`` 参数可显式覆盖环境变量（测试接缝：``get_executor("mock")`` /
    ``get_executor("openhands")``）。未知名字 → 告警并回退 ``openhands``。
    新执行体经 :func:`register_executor` 注册，无需改动本函数。

    Agent Profile 决议（段 A）：``exec_params.model_id`` 非空时，注入执行体的
    ``llm_model``（HttpAgentExecutor 实例），实现「按请求选模型」；无决议时完全沿用
    env 默认（零配置行为不变）。
    """
    selected = (
        name
        or (exec_params.agent_id if exec_params is not None else None)
        or os.environ.get(_EXECUTOR_ENV, "openhands")
    ).strip().lower()
    factory = _EXECUTOR_REGISTRY.get(selected)
    if factory is None:
        logger.warning("未知执行器 %r，回退 OpenHandsExecutor", selected)
        factory = _EXECUTOR_REGISTRY["openhands"]
    executor = factory()
    if (
        exec_params is not None
        and exec_params.model_id
        and hasattr(executor, "llm_model")
    ):
        executor.llm_model = exec_params.model_id
    return executor
