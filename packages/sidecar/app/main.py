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

import base64
import logging
import mimetypes
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import FastAPI
from fastapi.responses import JSONResponse
from pydantic import AwareDatetime, BaseModel, Field

from . import __version__
from ._contracts import StageConfig, StageContext, StageResult
from .cancellation import register as register_cancel, request_cancel, unregister as unregister_cancel
from .concurrency import get_stage_limiter
from .conversation import generate_conversation_id
from .executor import ExecParams, get_executor
from .retrieval_policy import retrieval_allowed
from .gate import build_pr_report, run_l1_check, summarize_l1
from .metrics import get_in_flight_gauge
from .agent_trace import read_trace_tail
from .run_registry import candidate_keys, latest_run_id, read_run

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


class CancelRequest(BaseModel):
    """POST /v1/stages/{id}/cancel 可选请求体（ADR-015 P0）。

    优先按 conversationId 精确取消（编排层正常路径）；只给 stageId 时按阶段粗粒度取消
    （人工在 UI 上点「停止该阶段」，编排层还没算出 conversationId 时）。
    """

    conversationId: str | None = None


class CancelResponse(BaseModel):
    acknowledged: bool
    stageId: str
    canceled: list[str] = []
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
        # ADR-015 P0：登记取消位——编排层取消 activity 后会打 POST /v1/stages/{id}/cancel，
        # 执行体在轮询循环里看到标记就停远端 run，避免「没人要了还在烧 token」。
        register_cancel(conversation_id, payload.context.stageId.value)
        # 段 A：编排层解析的 Agent Profile 决议（唯一决策）→ 逐请求选择执行体+模型；
        # 无决议时 get_executor(None, None) 完全沿用 env 默认（零配置行为不变）。
        profile = getattr(payload.context, "agentProfile", None)
        agent_id = profile.agentId if profile is not None else None
        exec_params = (
            ExecParams(agent_id=agent_id, model_id=profile.modelId)
            if profile is not None
            else None
        )
        # F-302 / ADR-013 §七：检索许可由平台侧策略判定，执行体只吃布尔量。
        allowed = retrieval_allowed(payload.context.stageId.value)
        if not allowed:
            logger.info(
                "阶段 %s 为 AI 驱动阶段：本次 run 关闭知识库检索（F-302）",
                payload.context.stageId.value,
            )
        result = get_executor(agent_id, exec_params).execute(
            payload.context,
            payload.config,
            conversation_id,
            retrieval_allowed=allowed,
        )
        return StageRunResponse(**result.model_dump(), conversationId=conversation_id)
    finally:
        if "conversation_id" in locals():
            unregister_cancel(conversation_id)
        gauge.dec()
        limiter.release()


@app.post(
    "/v1/stages/{id}/cancel",
    response_model=CancelResponse,
    summary="取消阶段执行（ADR-015 P0 人止损）",
)
def cancel_stage(id: str, payload: CancelRequest | None = None) -> CancelResponse:
    """要求该阶段在飞的执行体停止（幂等）。

    这是**旁路止损**，不是状态判定：阶段是否算取消、算失败还是重做，由编排层 workflow 决定
    （落 `failed` + `failure.code=USER_CANCELED` + `canceledBy`）。侧车只负责让远端 run 停下。

    命中为空的正常情况：执行已经结束（registered 已清理），或 run 在别的副本上——两种情况
    都返回 acknowledged=true，调用方无需重试。
    """
    hits = request_cancel(
        conversation_id=payload.conversationId if payload is not None else None,
        stage_id=id,
    )
    logger.info(
        "cancel stage=%s conversation=%s hit=%s",
        id,
        payload.conversationId if payload is not None else None,
        hits,
    )
    return CancelResponse(
        acknowledged=True,
        stageId=id,
        canceled=hits,
        timestamp=datetime.now(timezone.utc),
    )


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
    - ``max_concurrency``  并发上限（与信号量同源：DLC_MAX_CONCURRENT_STAGES，
      默认 4；HPA 阈值 = 本值的 80%）；
    - ``utilization``      in_flight / max_concurrency。

    采集路径：Prometheus json_exporter（或 scrape shim）→ prometheus-adapter →
    sidecar HPA（deploy/k8s/hpa-example.yaml；阈值见 deploy/SCALING.md §3）。
    """
    return InFlightMetricsResponse(**get_in_flight_gauge().snapshot())


class StageProgressResponse(BaseModel):
    """GET /v1/stages/progress 响应（ADR-015 P1：阶段内执行进度，只读）。"""

    ok: bool
    runId: str | None = None
    conversationId: str | None = None
    count: int = 0
    entries: list[dict[str, Any]] = Field(default_factory=list)


class ArtifactContentResponse(BaseModel):
    """GET /v1/artifacts/content 响应：产物文件内容（文本 base64 二选一）。"""

    ok: bool
    fileName: str
    size: int
    encoding: str  # 'text' | 'base64'
    content: str
    contentType: str
    mime: str


# 产物读取可寻址根：workspace（默认 openhands-workspace / DLC_OPENHANDS_WORKSPACE）
# 与只读沙箱（DLC_SANDBOX_ROOT，默认 /tmp/dlc-sandbox）——两者都按 conversation_id 分子目录。
def _artifact_roots() -> list[Path]:
    roots: list[Path] = []
    ws = os.environ.get("DLC_OPENHANDS_WORKSPACE") or "openhands-workspace"
    roots.append(Path(ws).expanduser())
    sb = os.environ.get("DLC_SANDBOX_ROOT") or "/tmp/dlc-sandbox"
    roots.append(Path(sb).expanduser())
    return roots


# A6：产物内容端点拒读的敏感文件（`.git` 元数据 / 凭据 / 私钥等）。精确名 + 特定后缀，
# 不做「.env*」前缀匹配，避免误伤 `.env.example` / `xxx_config.json` 等正常产物。
_SENSITIVE_PATH_PARTS = {
    ".git", ".env", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa",
    "known_hosts", "authorized_keys",
}
_SENSITIVE_PATH_SUFFIXES = (".pem", ".ppk")


def _safe_child(root: Path, conversation_id: str, uri: str) -> Path:
    """conversation 目录内按 uri 解析子文件；越权（../ 逃逸 / 敏感文件）抛 ValueError。

    - 路径逃逸：resolve 后必须仍在 conv_dir 内且为文件；
    - A6：拒绝读取 `.git` 元数据与凭据/私钥类文件（防经 artifact 端点外泄）。
    """
    conv_dir = (root / conversation_id).resolve()
    target = (conv_dir / uri).resolve()
    if not (target.is_relative_to(conv_dir) and target.is_file()):
        raise ValueError(f"产物路径越权或不存在: {uri}")
    parts = Path(uri).parts
    if any(
        part in _SENSITIVE_PATH_PARTS or part.endswith(_SENSITIVE_PATH_SUFFIXES)
        for part in parts
    ):
        raise ValueError(f"产物路径命中敏感文件，拒绝读取: {uri}")
    return target


@app.get(
    "/v1/stages/progress",
    response_model=StageProgressResponse,
    summary="阶段内实时进度（ADR-015 P1：agent 执行轨迹 JSONL 尾部，只读）",
)
def stages_progress(
    projectId: str,
    stageId: str,
    runId: str | None = None,
    goalRef: str | None = None,
    limit: int = 50,
) -> StageProgressResponse:
    """读取某阶段当前（或指定）run 的 agent 执行轨迹尾部。

    解析顺序：显式 runId → 该 (projectId, stageId) 最新登记的 run → 确定性 conversation_id
    （旧数据）。轨迹文件为 ``<DLC_AGENT_TRACES_DIR 或 agent-traces>/<conversationId>.jsonl``。
    旁路只读：找不到文件/坏行 → 空列表，不抛错、不改任何状态。
    """
    workspace_base = Path(os.environ.get("DLC_OPENHANDS_WORKSPACE") or "openhands-workspace")
    rid = runId or latest_run_id(workspace_base, projectId, stageId)
    conversation_id: str | None = None
    if rid:
        entry = read_run(workspace_base, rid)
        if isinstance(entry, dict) and isinstance(entry.get("conversationId"), str):
            conversation_id = entry["conversationId"]
    if conversation_id is None:
        conversation_id = generate_conversation_id(projectId, stageId, goalRef)
    traces_dir = Path(os.environ.get("DLC_AGENT_TRACES_DIR") or "agent-traces")
    bounded = max(1, min(int(limit), 500))
    entries = read_trace_tail(traces_dir, conversation_id, bounded)
    return StageProgressResponse(
        ok=True,
        runId=rid,
        conversationId=conversation_id,
        count=len(entries),
        entries=entries,
    )


@app.get(
    "/v1/artifacts/content",
    response_model=ArtifactContentResponse,
    summary="读取阶段产物文件内容（run 级工作区，按 runId/最新 run 定位）",
)
def artifact_content(
    projectId: str,
    stageId: str,
    uri: str,
    goalRef: str | None = None,
    runId: str | None = None,
) -> ArtifactContentResponse:
    """读取阶段产物文件内容。

    ADR-011 D3 起 workspace 按 **run** 隔离（``<workspace_base>/<runId>/``），路径无法再由
    conversation_id 反推，因此本端点按以下顺序解析目录（见 ``run_registry.candidate_keys``）：

    1. 显式 ``runId``（调用方知道是哪一次执行时最准）；
    2. 该 (projectId, stageId) **最新登记的 run**（索引目录 ``_runs/``）；
    3. ``conversation_id``（旧数据、readOnly 阶段的沙箱目录仍按会话键）。

    uri 为产物收集时的相对路径（如 ``docs/code-review/code-review-report.md``）。
    sidecar 持有工作区卷，故由本端点负责读内容——编排层/看板不直接碰文件系统。

    返回：文本类文件 encoding=text（content 为 utf-8 原文）；
    二进制（pdf/png 等）encoding=base64（content 为 base64，下载端解码）。
    """
    conversation_id = generate_conversation_id(projectId, stageId, goalRef)
    roots = _artifact_roots()
    keys = candidate_keys(
        roots[0] if roots else Path("."),
        project_id=projectId,
        stage_id=stageId,
        conversation_id=conversation_id,
        run_id=runId,
    )
    last_err: Exception | None = None
    candidates = [(root, key) for root in roots for key in keys]
    for root, key in candidates:
        try:
            path = _safe_child(root, key, uri)
        except (ValueError, OSError):
            continue
        try:
            data = path.read_bytes()
            name = path.name
            mime, _ = mimetypes.guess_type(path.name)
            if mime is None:
                mime = "application/octet-stream"
            try:
                text = data.decode("utf-8")
                return ArtifactContentResponse(
                    ok=True,
                    fileName=name,
                    size=len(data),
                    encoding="text",
                    content=text,
                    contentType=mime,
                    mime=mime,
                )
            except UnicodeDecodeError:
                return ArtifactContentResponse(
                    ok=True,
                    fileName=name,
                    size=len(data),
                    encoding="base64",
                    content=base64.b64encode(data).decode("ascii"),
                    contentType=mime,
                    mime=mime,
                )
        except OSError as exc:
            last_err = exc
    if last_err is not None:
        logger.warning("artifact read failed project=%s stage=%s uri=%s: %s", projectId, stageId, uri, last_err)
        raise last_err
    return JSONResponse(
        status_code=404,
        content={"ok": False, "error": {"name": "ArtifactNotFoundError", "message": f"产物文件不存在: {uri}"}},
    )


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
