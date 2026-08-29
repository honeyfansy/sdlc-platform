"""LlmExecutor —— 真实 AI 执行体（LLM 生成阶段产物，替换 MockExecutor 的确定性假产物）。

架构：
- 同步 ``httpx.Client`` POST ``{base_url}/v1/chat/completions``（OpenAI 兼容端点，
  路由为同步 ``def``，FastAPI 放线程池，阻塞安全）。
- LLM 返回 ``choices[0].message.content`` 作为产物正文，落盘到
  ``{artifact_dir}/{projectId}/{stageId}/{artifactId}.md``，返回契约 ``StageResult``。

错误语义（不抛异常穿透路由，AT-6：业务状态一律由路由映射 200）：
- LLM 非 2xx / 网络错误 / 超时 / 配置缺失 → ``StageResult(status=FAILED, artifacts=[],
  failure=Failure(code='LLM_CALL_FAILED', reason=<摘要>, retryable=True), metrics=...)``。

配置（构造参数优先，其次环境变量）：
- ``base_url``     ← ``DLC_LLM_BASE_URL``  （默认 http://127.0.0.1:8787）
- ``api_key``      ← ``DLC_LLM_API_KEY``   （真实部署必填；**仅 env/构造参数读取，
  绝不落代码/日志/错误摘要**——测试一律用假 token）
- ``model``        ← ``DLC_LLM_MODEL``     （默认 deepseek-v4-flash#oai）
- ``artifact_dir`` ← ``DLC_ARTIFACT_DIR``  （默认 artifacts）
- ``timeout``      （默认 60.0s）
- ``client``       （测试注入点：mock httpx 客户端，不起真实 LLM、不读真实 token）

AT-4：不自建锁、不持有跨请求共享状态；``get_executor()`` 每请求新建实例。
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
from .executor import StageExecutor  # 抽象基类；executor.py 对 llm_executor 采用延迟 import，无循环

logger = logging.getLogger(__name__)

_DEFAULT_BASE_URL = "http://127.0.0.1:8787"
_DEFAULT_MODEL = "deepseek-v4-flash#oai"
_DEFAULT_ARTIFACT_DIR = "artifacts"
_DEFAULT_TIMEOUT = 60.0
_DEFAULT_MAX_TOKENS = 2048

# stageId → 一句中文阶段任务（MVP 简单模板，不追求产物质量；内容注入/提示词版本化留后续）。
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
_FALLBACK_TASK = "阶段产物生成：按 SDLC 阶段语义输出对应产物。"
# 上游产物内容注入的最大字符数（网关 completion 有 2048 硬顶，截断防 prompt 超预算）。
_MAX_UPSTREAM_CHARS = 600

# ArtifactRef.type 映射：dev/test/cicd → code，其余 → doc（与 MockExecutor 一致）。
_CODE_STAGES = ("dev", "test", "cicd")


class LlmCallError(Exception):
    """LLM 网关返回非 2xx，或响应体不可解析（折叠为契约 FAILED，不穿透路由）。"""


class LlmExecutor(StageExecutor):
    """真实 AI 执行体：调 LLM 生成阶段产物并落盘，返回契约 StageResult。"""

    def __init__(
        self,
        base_url: str | None = None,
        api_key: str | None = None,
        model: str | None = None,
        artifact_dir: str | os.PathLike | None = None,
        timeout: float = _DEFAULT_TIMEOUT,
        client: httpx.Client | None = None,
    ) -> None:
        self.base_url = (
            base_url or os.environ.get("DLC_LLM_BASE_URL") or _DEFAULT_BASE_URL
        ).rstrip("/")
        # token 只从构造参数/env 读取；api_key=None 时 execute 直接 FAILED（不发起调用）。
        self.api_key = (
            api_key if api_key is not None else os.environ.get("DLC_LLM_API_KEY")
        )
        self.model = model or os.environ.get("DLC_LLM_MODEL") or _DEFAULT_MODEL
        self.artifact_dir = Path(
            artifact_dir
            or os.environ.get("DLC_ARTIFACT_DIR")
            or _DEFAULT_ARTIFACT_DIR
        )
        self.timeout = timeout
        self._client = client  # 测试注入点；None → execute 内自建并关闭

    # ------------------------------------------------------------------
    # StageExecutor.execute（同步；接口签名与 MockExecutor 零差异）
    # ------------------------------------------------------------------

    def execute(
        self,
        context: StageContext,
        config: StageConfig,
        conversation_id: str,
    ) -> StageResult:
        started = time.monotonic()
        prompt = self._build_prompt(context, config)
        try:
            content, tokens = self._call_llm(prompt)
        except LlmCallError as exc:
            return self._failure(str(exc), started)
        except httpx.TimeoutException:
            return self._failure(f"LLM 调用超时（timeout={self.timeout}s）", started)
        except httpx.HTTPError as exc:  # 网络层错误（连接拒绝/DNS/读超时之外的传输错误）
            return self._failure(f"LLM 网络错误：{type(exc).__name__}", started)
        except Exception as exc:  # noqa: BLE001 —— 防御：任何异常折叠为契约 FAILED，不穿透路由
            return self._failure(
                f"LLM 调用失败：{type(exc).__name__}: {str(exc)[:300]}", started
            )

        if not content.strip():
            # 实测：推理型模型可能把 max_tokens 预算全部耗尽在思维链上，content 返回空串
            # （网关 completion 上限 2048）。空产物不落盘，折叠为可重试 FAILED。
            return self._failure(
                "LLM 返回空产物（推理可能超出 max_tokens 预算）", started
            )

        artifact = self._build_artifact(context, conversation_id, content)
        self._write_artifact(context, artifact, content)
        duration_ms = int((time.monotonic() - started) * 1000)
        return StageResult(
            status=Status1.SUCCESS,
            artifacts=[artifact],
            metrics=Metrics(tokens=tokens, durationMs=duration_ms, retries=0),
        )

    # ------------------------------------------------------------------
    # LLM 调用
    # ------------------------------------------------------------------

    def _call_llm(self, prompt: str) -> tuple[str, int]:
        """POST /v1/chat/completions → (content, total_tokens)。

        非 2xx 抛 :class:`LlmCallError`（摘要含状态码与截断响应体，绝不带 Authorization 头）。
        """
        if not self.api_key:
            raise LlmCallError(
                "DLC_LLM_API_KEY 未配置，无法调用 LLM（token 仅从 env/构造参数读取）"
            )
        url = f"{self.base_url}/v1/chat/completions"
        payload = {
            "model": self.model,
            "messages": [{"role": "user", "content": prompt}],
            "max_tokens": _DEFAULT_MAX_TOKENS,
        }
        headers = {"Authorization": f"Bearer {self.api_key}"}

        client = self._client or httpx.Client(timeout=self.timeout)
        try:
            resp = client.post(url, json=payload, headers=headers)
        finally:
            if self._client is None:  # 自建客户端用毕即关；注入的 mock 客户端由测试持有
                client.close()

        if resp.status_code < 200 or resp.status_code >= 300:
            snippet = " ".join(resp.text.split())[:200]
            raise LlmCallError(f"LLM 网关返回 HTTP {resp.status_code}: {snippet}")

        data = resp.json()
        content = data["choices"][0]["message"]["content"]
        tokens = int(data.get("usage", {}).get("total_tokens", 0) or 0)
        return content, tokens

    # ------------------------------------------------------------------
    # 提示词（MVP 简单模板）
    # ------------------------------------------------------------------

    def _build_prompt(self, context: StageContext, config: StageConfig) -> str:
        stage_value = context.stageId.value
        task = _STAGE_TASKS.get(stage_value, _FALLBACK_TASK)
        upstream = self._build_upstream_block(context)
        goal_ref = context.goalRef or "（未指定）"
        return (
            "你是一个 SDLC 阶段执行体（sidecar LlmExecutor）。\n\n"
            f"【阶段任务】\n{task}\n\n"
            f"【项目】\n{context.projectId}\n\n"
            f"【目标引用（goalRef）】\n{goal_ref}\n\n"
            f"【上游产物】\n{upstream}\n\n"
            "【输出要求】\n"
            "请以 Markdown 格式输出本阶段产物正文；只输出产物正文本身，"
            "不要用 ``` 代码围栏包裹整篇文档，不要输出思考/推理过程。"
            "请简明扼要，正文控制在 300 字以内。"
        )

    def _build_upstream_block(self, context: StageContext) -> str:
        """构造"上游产物"提示词块：优先注入上游产物文件内容，文件缺失降级为 artifactId 列表。

        内容读取路径与 _write_artifact 落盘路径对齐（``{artifact_dir}/{projectId}/{stage}/{artifactId}.md``），
        单篇截断到 ``_MAX_UPSTREAM_CHARS``，防止超网关 completion 预算。
        """
        if not context.stageInputs:
            return "（无上游产物）"
        blocks: list[str] = []
        for ref in context.stageInputs:
            content = self._read_upstream_content(context.projectId, ref)
            header = f"- {ref.stage}@{ref.version}（{ref.artifactId}）"
            if content is None:
                blocks.append(f"{header}：内容不可用")
            else:
                blocks.append(f"{header} 内容：\n{content}")
        return "\n\n".join(blocks)

    def _read_upstream_content(
        self, project_id: str, ref: ArtifactRef
    ) -> str | None:
        """按本地产物文件路径读上游产物正文；文件缺失/读失败返回 None（降级，不阻断）。"""
        path = self.artifact_dir / project_id / ref.stage / f"{ref.artifactId}.md"
        try:
            text = path.read_text(encoding="utf-8")
        except OSError:
            return None
        if len(text) > _MAX_UPSTREAM_CHARS:
            text = text[:_MAX_UPSTREAM_CHARS] + "\n…（内容截断）"
        return text

    # ------------------------------------------------------------------
    # 产物构造 / 落盘
    # ------------------------------------------------------------------

    def _build_artifact(
        self, context: StageContext, conversation_id: str, content: str
    ) -> ArtifactRef:
        stage_value = context.stageId.value
        digest = hashlib.sha256(content.encode("utf-8")).hexdigest()
        artifact_id = f"llm-{stage_value}-{digest[:12]}"
        is_code = stage_value in _CODE_STAGES
        return ArtifactRef(
            artifactId=artifact_id,
            type=Type.CODE if is_code else Type.DOC,
            stage=stage_value,
            version="v1",
            uri=f"artifacts/{context.projectId}/{stage_value}/{artifact_id}.md",
            checksum=digest,
            producedBy="sidecar:llm-executor",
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

    def _write_artifact(
        self, context: StageContext, artifact: ArtifactRef, content: str
    ) -> Path:
        path = (
            self.artifact_dir
            / context.projectId
            / artifact.stage
            / f"{artifact.artifactId}.md"
        )
        path.parent.mkdir(parents=True, exist_ok=True)  # 幂等落盘；无锁（AT-4）
        path.write_text(content, encoding="utf-8")
        return path

    # ------------------------------------------------------------------
    # 失败折叠
    # ------------------------------------------------------------------

    def _failure(self, reason: str, started: float) -> StageResult:
        duration_ms = int((time.monotonic() - started) * 1000)
        logger.warning("LlmExecutor FAILED: %s", reason)
        return StageResult(
            status=Status1.FAILED,
            artifacts=[],
            failure=Failure(
                code="LLM_CALL_FAILED",
                reason=reason,
                retryable=True,
            ),
            metrics=Metrics(tokens=0, durationMs=duration_ms, retries=0),
        )
