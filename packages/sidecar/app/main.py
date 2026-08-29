"""FastAPI 应用入口（M-TOOL-01 HTTP 契约：I-20/21/22）。

- POST /v1/stages/run        请求 = StageContext + StageConfig，响应 = StageResult + conversationId
- POST /v1/stages/{id}/confirm  动作级确认（ConfirmationPolicy，MVP 桩 → ack）
- GET  /v1/health            健康检查（ok/modelTemplate/version，modelTemplate 读 DLC_MODEL_TEMPLATE）

HTTP 语义（AT-6）：StageResult.status 的 SUCCESS/FAILED/GATE_BLOCKED/NEEDS_REVIEW
均为业务状态，一律 HTTP 200；仅请求体 schema 校验失败返回 422
（缺字段/类型错/多余字段，由 FastAPI 自动映射 RequestValidationError）。
"""

from __future__ import annotations

import logging
import os
from datetime import datetime, timezone

from fastapi import FastAPI
from pydantic import AwareDatetime, BaseModel

from . import __version__
from ._contracts import StageConfig, StageContext, StageResult
from .conversation import generate_conversation_id
from .executor import get_executor

logger = logging.getLogger(__name__)

app = FastAPI(
    title="DLC Sidecar (M-TOOL-01)",
    description="Python 工具层边车：阶段执行 / 动作级确认 / 健康检查（契约冻结 generated.py）",
    version=__version__,
)


# --------------------------------------------------------------------------
# 请求/响应模型
# --------------------------------------------------------------------------


class StageRunRequest(BaseModel):
    """POST /v1/stages/run 请求体：StageContext + StageConfig（与 generated.py 对齐）。"""

    context: StageContext
    config: StageConfig


class StageRunResponse(StageResult):
    """StageResult 契约超集：额外附带 conversationId（幂等/续跑锚点）。

    保持 StageResult 兼容——编排层可继续按 StageResult 解析（多余字段被忽略），
    同时 sidecar 显式返回会话锚点。
    """

    conversationId: str


class ConfirmRequest(BaseModel):
    """POST /v1/stages/{id}/confirm 可选请求体（MVP 桩仅记录，不做业务校验）。"""

    action: str | None = None
    actor: str | None = None


class ConfirmResponse(BaseModel):
    acknowledged: bool
    stageId: str
    policy: str
    timestamp: AwareDatetime


class HealthResponse(BaseModel):
    ok: bool
    modelTemplate: str | None
    version: str


# --------------------------------------------------------------------------
# 路由
# --------------------------------------------------------------------------


@app.post(
    "/v1/stages/run",
    response_model=StageRunResponse,
    summary="执行阶段（M-TOOL-01 / I-20）",
)
def run_stage(payload: StageRunRequest) -> StageRunResponse:
    """执行一个阶段：确定性 conversation_id + StageExecutor（默认 Mock）。"""
    conversation_id = generate_conversation_id(
        payload.context.projectId,
        payload.context.stageId.value,
        payload.context.goalRef,
    )
    result = get_executor().execute(
        payload.context, payload.config, conversation_id
    )
    return StageRunResponse(**result.model_dump(), conversationId=conversation_id)


@app.post(
    "/v1/stages/{id}/confirm",
    response_model=ConfirmResponse,
    summary="动作级确认（M-TOOL-01 / I-21，ConfirmationPolicy MVP 桩）",
)
def confirm_stage(id: str, payload: ConfirmRequest | None = None) -> ConfirmResponse:
    """动作级确认（ConfirmationPolicy）—— MVP 桩：直接返回 ack。

    集成阶段将按 ConfirmationPolicy（如高危动作需二次确认）校验动作，
    并经编排层写幂等确认记录（AT-5 requestId 幂等由编排层负责）。
    """
    logger.info(
        "confirm stage=%s action=%s actor=%s（MVP 桩 ack）",
        id,
        payload.action if payload else None,
        payload.actor if payload else None,
    )
    return ConfirmResponse(
        acknowledged=True,
        stageId=id,
        policy="mvp-stub",
        timestamp=datetime.now(timezone.utc),
    )


@app.get(
    "/v1/health",
    response_model=HealthResponse,
    summary="健康检查（M-TOOL-01 / I-22，防模型连接漂移）",
)
def health() -> HealthResponse:
    """健康检查：modelTemplate 读环境变量 DLC_MODEL_TEMPLATE。

    缺失时 ok=true 且 modelTemplate=null，并记录 warning——
    健康断言据此暴露"模型模板未配置"的漂移风险，而非直接降级为不健康。
    """
    model_template = os.environ.get("DLC_MODEL_TEMPLATE")
    if model_template is None:
        logger.warning(
            "DLC_MODEL_TEMPLATE 未设置：modelTemplate=null（健康断言防模型连接漂移）"
        )
    return HealthResponse(
        ok=True,
        modelTemplate=model_template,
        version=__version__,
    )


if __name__ == "__main__":  # 便捷本地启动：python -m app.main
    import uvicorn

    uvicorn.run("app.main:app", host="127.0.0.1", port=8000, reload=False)
