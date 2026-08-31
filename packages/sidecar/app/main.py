"""FastAPI 应用入口（M-TOOL-01 HTTP 契约：I-20/21/22 + G-14 工具链 L1 桥接）。

- POST /v1/stages/run        请求 = StageContext + StageConfig，响应 = StageResult + conversationId
- POST /v1/stages/{id}/confirm  动作级确认（ConfirmationPolicy，MVP 桩 → ack）
- GET  /v1/health            健康检查（ok/modelTemplate/version，modelTemplate 读 DLC_MODEL_TEMPLATE）
- GET  /v1/metrics/in-flight Phase 3 弹性伸缩采集：当前 in-flight stage executions
                             数（peak/total/max_concurrency/utilization），见 app/metrics.py
- POST /v1/gate/l1           G-14：L1 门禁封装为流水线 stage（失败仅标记 passed=false，WBS 4.8）
- POST /v1/gate/pr-report    G-14：AI 预检报告 Markdown，供流水线贴 PR 评论区（WBS 4.8）

HTTP 语义（AT-6）：StageResult.status 的 SUCCESS/FAILED/GATE_BLOCKED/NEEDS_REVIEW
均为业务状态，一律 HTTP 200；仅请求体 schema 校验失败返回 422
（缺字段/类型错/多余字段，由 FastAPI 自动映射 RequestValidationError）。
Phase 4 并发信号量超限返回 **429 + Retry-After**（协议层可重试错误，非业务状态——
上游编排层收到 429 重试安全，见 AT-5 requestId 幂等）。
"""

from __future__ import annotations

import logging
import os
from datetime import datetime, timezone

from fastapi import FastAPI
from fastapi.responses import JSONResponse
from pydantic import AwareDatetime, BaseModel, Field

from . import __version__
from ._contracts import StageConfig, StageContext, StageResult
from .concurrency import get_stage_limiter
from .conversation import generate_conversation_id
from .executor import get_executor
from .gate import build_pr_report, run_l1_check, summarize_l1
from .metrics import get_in_flight_gauge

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


class InFlightMetricsResponse(BaseModel):
    """GET /v1/metrics/in-flight 响应（Phase 3 弹性伸缩采集，app/metrics.py）。"""

    in_flight: int
    peak: int
    total: int
    max_concurrency: int
    utilization: float


class GateL1Request(BaseModel):
    """POST /v1/gate/l1 请求体：流水线 stage 调用的 L1 门禁输入（G-14，WBS 4.8）。

    零契约变更：artifacts 为产物 dict 列表（每项含 metaHeader），metaHeader 为流水线级
    头信息（可选，透传进报告）。stageId 必填——缺失由 FastAPI 映射 422。
    """

    stageId: str
    artifacts: list[dict] = Field(default_factory=list)
    metaHeader: dict | None = None


class GateL1Response(BaseModel):
    """POST /v1/gate/l1 响应：L1 判定（passed/violations）+ 一句话摘要 report。"""

    passed: bool
    violations: list[str]
    report: str


class GatePrReportRequest(GateL1Request):
    """POST /v1/gate/pr-report 请求体（与 L1 同构，G-14）。"""


class GatePrReportResponse(BaseModel):
    """POST /v1/gate/pr-report 响应：AI 预检报告 Markdown（贴 PR 评论区用）。"""

    markdown: str


# --------------------------------------------------------------------------
# 路由
# --------------------------------------------------------------------------


@app.post(
    "/v1/stages/run",
    response_model=StageRunResponse,
    summary="执行阶段（M-TOOL-01 / I-20）",
)
def run_stage(payload: StageRunRequest) -> StageRunResponse | JSONResponse:
    """执行一个阶段：确定性 conversation_id + StageExecutor（默认 OpenHands 真 AI；
    MockExecutor 仅显式 ``DLC_EXECUTOR=mock`` 才启用，供测试/CI）。

    Phase 4 并发信号量（AI 调用层限流，deployment-architecture.md §6.3）：
    in-flight stage executions 上限 ``DLC_MAX_CONCURRENT_STAGES``（默认 4），
    超限返回 **429 + Retry-After**（协议层可重试错误；每个 stage = 一串 LLM 调用，
    限流防打爆上游 Agent Server / LLM 网关）。信号量在进入执行前占用、finally 释放。

    in-flight 计数（Phase 3 弹性伸缩）：进入执行前 inc、离开时 finally dec——
    ``GET /v1/metrics/in-flight`` 即采集该计数（线程安全，见 app/metrics.py）。
    """
    limiter = get_stage_limiter()
    if not limiter.try_acquire():
        return JSONResponse(
            status_code=429,
            content={
                "ok": False,
                "error": {
                    "name": "ConcurrencyLimitError",
                    "message": (
                        f"AI 执行并发已达上限（{limiter.max_concurrent} 个 in-flight "
                        "stage executions），请稍后重试"
                    ),
                },
            },
            headers={"Retry-After": "5"},  # MVP 固定 5s；真实值 = 槽位释放时间
        )
    gauge = get_in_flight_gauge()
    gauge.inc()
    try:
        conversation_id = generate_conversation_id(
            payload.context.projectId,
            payload.context.stageId.value,
            payload.context.goalRef,
        )
        result = get_executor().execute(
            payload.context, payload.config, conversation_id
        )
        return StageRunResponse(**result.model_dump(), conversationId=conversation_id)
    finally:
        gauge.dec()
        limiter.release()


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


@app.get(
    "/v1/metrics/in-flight",
    response_model=InFlightMetricsResponse,
    summary="运行指标（Phase 3 弹性伸缩：in-flight stage executions）",
)
def metrics_in_flight() -> InFlightMetricsResponse:
    """当前 in-flight stage executions 数（sidecar 弹性伸缩首选指标）。

    - ``in_flight``        当前同时执行的 stage 数（供 HPA/Prometheus 采集）；
    - ``peak``             进程启动以来峰值（压测标定容量参考）；
    - ``total``            进程启动以来累计执行数；
    - ``max_concurrency``  并发上限（DLC_SIDECAR_MAX_CONCURRENCY，默认 40 =
      uvicorn 同步 def 路由的线程池上限）；
    - ``utilization``      in_flight / max_concurrency。

    采集路径：Prometheus json_exporter（或 scrape shim）→ prometheus-adapter →
    sidecar HPA（deploy/k8s/hpa-example.yaml；阈值见 deploy/SCALING.md §3）。
    """
    return InFlightMetricsResponse(**get_in_flight_gauge().snapshot())


@app.post(
    "/v1/gate/l1",
    response_model=GateL1Response,
    summary="L1 脚本级门禁（G-14：门禁封装为流水线 stage，WBS 4.8）",
)
def gate_l1(payload: GateL1Request) -> GateL1Response:
    """L1 门禁封装为流水线 stage：MVP 确定性检查（metaHeader 四字段 + contractVersion 主版本兼容）。

    失败仅标记（passed=false + violations + report），不阻断——是否阻断由流水线
    stage 配置决定（「门禁封装为流水线 stage：失败仅标记或条件阻断」的最小落地）。
    """
    passed, violations = run_l1_check(payload.stageId, payload.artifacts)
    report = summarize_l1(payload.stageId, len(payload.artifacts), passed, violations)
    logger.info(
        "gate/l1 stage=%s artifacts=%d passed=%s violations=%d",
        payload.stageId,
        len(payload.artifacts),
        passed,
        len(violations),
    )
    return GateL1Response(passed=passed, violations=violations, report=report)


@app.post(
    "/v1/gate/pr-report",
    response_model=GatePrReportResponse,
    summary="AI 预检报告 Markdown（G-14：PR 评论预检报告，WBS 4.8）",
)
def gate_pr_report(payload: GatePrReportRequest) -> GatePrReportResponse:
    """生成「AI 预检报告」Markdown（含 stageId、产物数、L1 通过/违规清单、
    结论「可作人工 PR 评审参考」），供流水线贴到 PR 评论区。

    实际贴 PR 由流水线/上层完成——本端点只产出 markdown（L1 桥接的
    「PR 评论贴预检报告」落地，报告作为人工评审参考）。
    """
    markdown = build_pr_report(payload.stageId, payload.artifacts, payload.metaHeader)
    return GatePrReportResponse(markdown=markdown)


if __name__ == "__main__":  # 便捷本地启动：python -m app.main
    import uvicorn

    uvicorn.run("app.main:app", host="127.0.0.1", port=8000, reload=False)
