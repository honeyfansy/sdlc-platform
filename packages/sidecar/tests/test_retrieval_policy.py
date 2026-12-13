"""F-302 阶段检索分档（ADR-013 §七）落地验证。

分层：
- ``retrieval_policy``：AI 驱动阶段 closed、人机阶段 read-only、env 覆盖与逃生阀
- ``_build_prompt``：AI 驱动阶段注入「禁止检索」约束，人机阶段注入「只读检索」约束
- ``execute``：检索布尔量由 platform 传入，执行体只消费（Mock 执行体接受该参数）
"""

from __future__ import annotations

import pytest

from app._contracts import StageConfig, StageContext
from app.executor import MockExecutor
from app.openhands_executor import OpenHandsExecutor
from app.retrieval_policy import (
    AI_DRIVEN_STAGES,
    ai_driven_stages,
    explain,
    retrieval_allowed,
    retrieval_mode,
)

TRACE_ID = "0123456789abcdef0123456789abcdef"


def _context(stage: str = "develop") -> StageContext:
    return StageContext(
        projectId="proj-x",
        stageId=stage,
        stageInputs=[],
        goalRef="GR-1",
        traceId=TRACE_ID,
    )


def _executor(tmp_path) -> OpenHandsExecutor:
    return OpenHandsExecutor(
        agent_server_base="http://oh:8080",
        session_api_key="test-key",
        llm_api_key="test-llm-key",
        workspace_base=tmp_path / "work",
        traces_dir=tmp_path / "traces",
    )


# ---------------------------------------------------------------- policy


def test_ai_driven_stages_closed(monkeypatch):
    monkeypatch.delenv("DLC_AI_DRIVEN_STAGES", raising=False)
    monkeypatch.delenv("DLC_RETRIEVAL_ALLOW_STAGES", raising=False)
    for stage in AI_DRIVEN_STAGES:
        assert retrieval_allowed(stage) is False
        assert retrieval_mode(stage) == "closed"


def test_human_stages_read_only(monkeypatch):
    monkeypatch.delenv("DLC_AI_DRIVEN_STAGES", raising=False)
    monkeypatch.delenv("DLC_RETRIEVAL_ALLOW_STAGES", raising=False)
    for stage in ("prepare", "requirement", "architecture", "test-strategy"):
        assert retrieval_allowed(stage) is True
        assert retrieval_mode(stage) == "read-only"


def test_env_can_extend_closed_set(monkeypatch):
    monkeypatch.setenv("DLC_AI_DRIVEN_STAGES", "develop,release")
    monkeypatch.delenv("DLC_RETRIEVAL_ALLOW_STAGES", raising=False)
    assert retrieval_allowed("release") is False
    assert ai_driven_stages() == ("develop", "release")
    # 未列出的阶段仍按人机阶段处理
    assert retrieval_allowed("test") is True


def test_escape_hatch_allows_stage(monkeypatch):
    monkeypatch.delenv("DLC_AI_DRIVEN_STAGES", raising=False)
    monkeypatch.setenv("DLC_RETRIEVAL_ALLOW_STAGES", "develop")
    assert retrieval_allowed("develop") is True
    assert "只读" in explain("develop")


def test_explain_mentions_reason():
    assert "AI 驱动阶段" in explain("code-review")
    assert "人机阶段" in explain("architecture")


# ----------------------------------------------------------------- prompt


def test_ai_stage_prompt_forbids_retrieval(tmp_path):
    exe = _executor(tmp_path)
    exe._retrieval_allowed = False
    prompt = exe._build_prompt(_context("develop"))
    assert "【检索约束（F-302）】" in prompt
    assert "禁止检索外部知识库" in prompt
    assert "信息缺口" in prompt


def test_human_stage_prompt_allows_readonly(tmp_path):
    exe = _executor(tmp_path)
    exe._retrieval_allowed = True
    prompt = exe._build_prompt(_context("requirement"))
    assert "【检索约束（F-302）】" in prompt
    assert "允许只读检索" in prompt
    assert "禁止检索" not in prompt


def test_execute_accepts_retrieval_flag(tmp_path):
    """Mock 执行体接受该关键字参数（签名在抽象基类统一，implementations 不漏参）。"""
    result = MockExecutor().execute(
        _context("develop"),
        StageConfig(templateRef={"id": "tpl", "version": "v1.0.0"}, gates=[]),
        "00000000-0000-0000-0000-000000000000",
        retrieval_allowed=False,
    )
    assert result.status.value == "SUCCESS"


@pytest.mark.parametrize("stage", ["develop", "code-review", "test", "document"])
def test_all_ai_stages_covered(tmp_path, stage):
    exe = _executor(tmp_path)
    exe._retrieval_allowed = retrieval_allowed(stage)
    assert "禁止检索外部知识库" in exe._build_prompt(_context(stage))