"""LlmExecutor 单元测试（注入 mock httpx 客户端：不起真实 LLM、不读真实 token）。

覆盖：
- 提示词构造：各 stageId 阶段任务 / 上游产物列表（artifactId@version）/ goalRef / 项目
- LLM 成功 → 产物落盘 + ArtifactRef 字段
  （artifactId=llm-{stage}-{sha256[:12]}、uri、checksum=sha256(content)、type 映射、tokens、metaHeader）
- LLM 非 2xx → FAILED（LLM_CALL_FAILED / retryable）
- 网络错误 → FAILED、超时 → FAILED、响应不可解析 → FAILED、api_key 缺失 → FAILED
- get_executor("llm") 选择 + 环境变量配置兜底
"""

from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone

import httpx
import pytest

from app._contracts import (
    ArtifactRef,
    MetaHeader,
    StageConfig,
    StageContext,
    Status1,
    Type,
)
from app.llm_executor import LlmExecutor

TRACE_ID = "0123456789abcdef0123456789abcdef"
CONVERSATION_ID = "00000000-0000-0000-0000-000000000000"


# --------------------------------------------------------------------------
# mock 客户端（注入，不起真实 LLM）
# --------------------------------------------------------------------------


class _FakeResponse:
    def __init__(self, status_code: int = 200, json_data: dict | None = None, text: str = ""):
        self.status_code = status_code
        self._json_data = json_data if json_data is not None else {}
        self.text = text or json.dumps(self._json_data)

    def json(self):
        return self._json_data


class _FakeClient:
    """记录 post 调用；可注入响应或抛异常（网络/超时）。"""

    def __init__(self, response: _FakeResponse | None = None, exc: Exception | None = None):
        self.response = response
        self.exc = exc
        self.calls: list[dict] = []

    def post(self, url, json=None, headers=None):
        self.calls.append({"url": url, "json": json, "headers": headers})
        if self.exc is not None:
            raise self.exc
        return self.response


# --------------------------------------------------------------------------
# 契约模型工厂
# --------------------------------------------------------------------------


def _artifact(stage: str, artifact_id: str) -> ArtifactRef:
    return ArtifactRef(
        artifactId=artifact_id,
        type=Type.DOC,
        stage=stage,
        version="v1",
        uri=f"artifacts/p/{stage}/{artifact_id}.md",
        checksum="a" * 64,
        producedBy="sidecar:mock-executor",
        metaHeader=MetaHeader(
            type="doc",
            stage=stage,
            generated_at=datetime.now(timezone.utc),
            contractVersion="0.1.0",
            based_on={"projectId": "p", "goalRef": "", "conversationId": ""},
        ),
    )


def _context(
    stage: str = "req",
    inputs: list[ArtifactRef] | None = None,
    goal: str | None = "GR-001",
) -> StageContext:
    return StageContext(
        projectId="proj-x",
        stageId=stage,  # pydantic v2 字符串 → StageId 枚举自动强转
        stageInputs=inputs or [],
        goalRef=goal,
        traceId=TRACE_ID,
    )


def _config() -> StageConfig:
    # templateRef 由 dict 自动强转（_contracts 未导出 TemplateRef，仅导出冻结契约白名单）
    return StageConfig(
        templateRef={"id": "tpl-doc", "version": "v1.0.0"},
        gates=[],
    )


def _ok_response(content: str = "# 需求文档\n\n正文", tokens: int = 321) -> _FakeResponse:
    return _FakeResponse(
        status_code=200,
        json_data={
            "choices": [
                {"message": {"content": content, "reasoning_content": "思维链（忽略）"}}
            ],
            "usage": {"total_tokens": tokens},
        },
    )


# --------------------------------------------------------------------------
# 提示词构造
# --------------------------------------------------------------------------


@pytest.mark.parametrize(
    "stage,keyword",
    [
        ("prepare", "Backlog"),
        ("req", "需求"),
        ("arch", "架构"),
        ("test-prep", "测试策略"),
        ("test-case", "测试用例"),
        ("dev", "代码"),
        ("test", "测试结果"),
        ("cicd", "CI/CD"),
        ("doc", "文档"),
    ],
)
def test_build_prompt_stage_task(stage, keyword):
    prompt = LlmExecutor(api_key="test-key")._build_prompt(_context(stage), _config())
    assert "SDLC" in prompt
    assert "【阶段任务】" in prompt
    assert keyword in prompt


def test_build_prompt_upstream_artifacts_and_goal_ref():
    inputs = [_artifact("req", "req-1"), _artifact("arch", "arch-1")]
    prompt = LlmExecutor(api_key="test-key")._build_prompt(
        _context("req", inputs=inputs, goal="GR-007"), _config()
    )
    assert "【上游产物】" in prompt
    assert "req@v1" in prompt
    assert "arch@v1" in prompt
    assert "GR-007" in prompt
    assert "proj-x" in prompt


def test_build_prompt_no_upstream_no_goal():
    prompt = LlmExecutor(api_key="test-key")._build_prompt(
        _context("req", inputs=[], goal=None), _config()
    )
    assert "无上游产物" in prompt
    assert "未指定" in prompt


def test_build_prompt_injects_upstream_content(tmp_path):
    """上游产物文件存在时，注入其正文内容（路径与 _write_artifact 落盘对齐）。"""
    exe = LlmExecutor(api_key="test-key", artifact_dir=tmp_path)
    upstream = tmp_path / "proj-x" / "req" / "req-1.md"
    upstream.parent.mkdir(parents=True, exist_ok=True)
    upstream.write_text("这是需求文档正文：功能 A 需要登录。", encoding="utf-8")

    prompt = exe._build_prompt(_context("req", inputs=[_artifact("req", "req-1")]), _config())
    assert "req@v1" in prompt
    assert "这是需求文档正文：功能 A 需要登录。" in prompt


def test_build_prompt_upstream_missing_degrades(tmp_path):
    """上游产物文件缺失 → 降级为"内容不可用"（不阻断、不抛异常）。"""
    exe = LlmExecutor(api_key="test-key", artifact_dir=tmp_path)
    prompt = exe._build_prompt(_context("req", inputs=[_artifact("req", "req-1")]), _config())
    assert "req@v1" in prompt
    assert "内容不可用" in prompt


def test_build_prompt_truncates_long_upstream(tmp_path):
    """超长上游内容截断到 _MAX_UPSTREAM_CHARS，防超网关 completion 预算。"""
    exe = LlmExecutor(api_key="test-key", artifact_dir=tmp_path)
    upstream = tmp_path / "proj-x" / "req" / "req-1.md"
    upstream.parent.mkdir(parents=True, exist_ok=True)
    upstream.write_text("字" * 2000, encoding="utf-8")

    prompt = exe._build_prompt(_context("req", inputs=[_artifact("req", "req-1")]), _config())
    assert "内容截断" in prompt
    assert prompt.count("字") < 1000  # 原 2000 字被截到 600 字


# --------------------------------------------------------------------------
# LLM 成功 → 产物落盘 + ArtifactRef 字段
# --------------------------------------------------------------------------


def test_execute_success_writes_artifact(tmp_path):
    content = "# 需求文档\n\n正文内容"
    client = _FakeClient(response=_ok_response(content=content, tokens=432))
    executor = LlmExecutor(
        base_url="http://llm.test",
        api_key="test-key",
        model="m1",
        artifact_dir=tmp_path,
        client=client,
    )
    result = executor.execute(_context("req"), _config(), CONVERSATION_ID)

    assert result.status == Status1.SUCCESS
    assert result.failure is None
    assert len(result.artifacts) == 1
    artifact = result.artifacts[0]

    digest = hashlib.sha256(content.encode("utf-8")).hexdigest()
    expected_id = f"llm-req-{digest[:12]}"
    assert artifact.artifactId == expected_id
    assert artifact.type == Type.DOC  # req → doc
    assert artifact.stage == "req"
    assert artifact.version == "v1"
    assert artifact.uri == f"artifacts/proj-x/req/{expected_id}.md"
    assert artifact.checksum == digest  # sha256(content)
    assert artifact.producedBy == "sidecar:llm-executor"
    assert artifact.metaHeader.contractVersion == "0.1.0"
    assert artifact.metaHeader.type == "doc"
    assert artifact.metaHeader.based_on == {
        "projectId": "proj-x",
        "goalRef": "GR-001",
        "conversationId": CONVERSATION_ID,
    }

    assert result.metrics.tokens == 432
    assert result.metrics.retries == 0
    assert result.metrics.durationMs >= 0

    # 落盘校验
    path = tmp_path / "proj-x" / "req" / f"{expected_id}.md"
    assert path.exists()
    assert path.read_text(encoding="utf-8") == content

    # 请求体校验（OpenAI 兼容端点）
    call = client.calls[0]
    assert call["url"] == "http://llm.test/v1/chat/completions"
    assert call["headers"]["Authorization"] == "Bearer test-key"  # 假 token
    assert call["json"]["model"] == "m1"
    assert call["json"]["messages"][0]["role"] == "user"
    assert "【阶段任务】" in call["json"]["messages"][0]["content"]
    assert call["json"]["max_tokens"] > 0


@pytest.mark.parametrize(
    "stage,expected_type",
    [
        ("dev", Type.CODE),
        ("test", Type.CODE),
        ("cicd", Type.CODE),
        ("req", Type.DOC),
        ("arch", Type.DOC),
        ("test-case", Type.DOC),
        ("doc", Type.DOC),
    ],
)
def test_execute_artifact_type_mapping(tmp_path, stage, expected_type):
    client = _FakeClient(response=_ok_response(content="# x"))
    result = LlmExecutor(
        api_key="test-key", artifact_dir=tmp_path, client=client
    ).execute(_context(stage), _config(), CONVERSATION_ID)
    assert result.status == Status1.SUCCESS
    assert result.artifacts[0].type == expected_type


def test_execute_success_usage_missing_tokens_zero(tmp_path):
    resp = _FakeResponse(
        status_code=200, json_data={"choices": [{"message": {"content": "x"}}]}
    )
    result = LlmExecutor(
        api_key="test-key", artifact_dir=tmp_path, client=_FakeClient(response=resp)
    ).execute(_context("req"), _config(), CONVERSATION_ID)
    assert result.status == Status1.SUCCESS
    assert result.metrics.tokens == 0


# --------------------------------------------------------------------------
# 错误折叠：非 2xx / 网络错误 / 超时 / 响应不可解析 / api_key 缺失 → FAILED
# --------------------------------------------------------------------------


def test_execute_non_2xx_failed(tmp_path):
    client = _FakeClient(response=_FakeResponse(status_code=502, text="bad gateway"))
    result = LlmExecutor(
        api_key="test-key", artifact_dir=tmp_path, client=client
    ).execute(_context("req"), _config(), CONVERSATION_ID)

    assert result.status == Status1.FAILED
    assert result.artifacts == []
    assert result.gateReport is None
    assert result.failure is not None
    assert result.failure.code == "LLM_CALL_FAILED"
    assert result.failure.retryable is True
    assert "502" in result.failure.reason
    assert result.metrics.tokens == 0
    assert result.metrics.durationMs >= 0


def test_execute_network_error_failed(tmp_path):
    client = _FakeClient(exc=httpx.ConnectError("connection refused"))
    result = LlmExecutor(
        api_key="test-key", artifact_dir=tmp_path, client=client
    ).execute(_context("req"), _config(), CONVERSATION_ID)

    assert result.status == Status1.FAILED
    assert result.failure.code == "LLM_CALL_FAILED"
    assert "网络错误" in result.failure.reason
    assert result.failure.retryable is True


def test_execute_timeout_failed(tmp_path):
    client = _FakeClient(exc=httpx.TimeoutException("read timeout"))
    result = LlmExecutor(
        api_key="test-key", artifact_dir=tmp_path, client=client
    ).execute(_context("req"), _config(), CONVERSATION_ID)

    assert result.status == Status1.FAILED
    assert result.failure.code == "LLM_CALL_FAILED"
    assert "超时" in result.failure.reason
    assert result.failure.retryable is True


def test_execute_unparseable_response_failed(tmp_path):
    client = _FakeClient(response=_FakeResponse(status_code=200, text="not-json"))
    result = LlmExecutor(
        api_key="test-key", artifact_dir=tmp_path, client=client
    ).execute(_context("req"), _config(), CONVERSATION_ID)

    assert result.status == Status1.FAILED
    assert result.failure.code == "LLM_CALL_FAILED"
    assert "LLM 调用失败" in result.failure.reason


def test_execute_empty_content_failed(tmp_path):
    """实测：推理型模型可能把预算耗尽在思维链上返回空 content → 折叠 FAILED 且不落盘。"""
    client = _FakeClient(response=_ok_response(content="   \n"))
    executor = LlmExecutor(
        api_key="test-key", artifact_dir=tmp_path, client=client
    )
    result = executor.execute(_context("req"), _config(), CONVERSATION_ID)

    assert result.status == Status1.FAILED
    assert result.failure.code == "LLM_CALL_FAILED"
    assert "空产物" in result.failure.reason
    assert result.artifacts == []
    assert list(tmp_path.rglob("*.md")) == []  # 空产物不落盘


def test_execute_missing_api_key_failed(tmp_path, monkeypatch):
    monkeypatch.delenv("DLC_LLM_API_KEY", raising=False)
    client = _FakeClient(response=_ok_response())
    result = LlmExecutor(
        api_key=None, artifact_dir=tmp_path, client=client
    ).execute(_context("req"), _config(), CONVERSATION_ID)

    assert result.status == Status1.FAILED
    assert result.failure.code == "LLM_CALL_FAILED"
    assert "API_KEY" in result.failure.reason
    assert client.calls == []  # 未发起任何 LLM 调用


# --------------------------------------------------------------------------
# 工厂选择与环境变量配置
# --------------------------------------------------------------------------


def test_get_executor_llm_selection(monkeypatch):
    from app.executor import MockExecutor, get_executor

    # 显式 name 参数（测试接缝）
    assert isinstance(get_executor("llm"), LlmExecutor)
    # 环境变量 DLC_EXECUTOR=llm
    monkeypatch.setenv("DLC_EXECUTOR", "llm")
    assert isinstance(get_executor(), LlmExecutor)
    # 默认（env 未设）→ mock，原有行为不破坏
    monkeypatch.delenv("DLC_EXECUTOR", raising=False)
    assert isinstance(get_executor(), MockExecutor)


def test_env_defaults(monkeypatch, tmp_path):
    monkeypatch.setenv("DLC_LLM_BASE_URL", "http://env.test/")
    monkeypatch.setenv("DLC_LLM_API_KEY", "test-key")
    monkeypatch.setenv("DLC_LLM_MODEL", "env-model")
    monkeypatch.setenv("DLC_ARTIFACT_DIR", str(tmp_path))
    executor = LlmExecutor()
    assert executor.base_url == "http://env.test"  # 尾斜杠归一
    assert executor.api_key == "test-key"
    assert executor.model == "env-model"
    assert executor.artifact_dir == tmp_path


def test_defaults_without_env(monkeypatch):
    for var in (
        "DLC_LLM_BASE_URL",
        "DLC_LLM_API_KEY",
        "DLC_LLM_MODEL",
        "DLC_ARTIFACT_DIR",
    ):
        monkeypatch.delenv(var, raising=False)
    executor = LlmExecutor()
    assert executor.base_url == "http://127.0.0.1:8787"
    assert executor.api_key is None  # 未配置 → execute 时 FAILED（不发起调用）
    assert executor.model == "deepseek-v4-flash#oai"
    assert executor.artifact_dir.name == "artifacts"
    assert executor.timeout == 60.0
