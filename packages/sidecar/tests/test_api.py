"""M-TOOL-01 sidecar HTTP 契约测试（I-20/21/22）。

覆盖：
- POST /v1/stages/run：合法请求 → 确定性 StageResult（conversationId 幂等）
- POST /v1/stages/run：schema 校验失败 → 422
- POST /v1/stages/run：四值业务状态（FAILED/GATE_BLOCKED/NEEDS_REVIEW）→ 一律 200（AT-6）
- GET  /v1/health：DLC_MODEL_TEMPLATE 断言（设置/缺失）
- POST /v1/stages/{id}/confirm：MVP 桩 → ack
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from pathlib import Path

from app.main import _safe_child, app
from app.conversation import generate_conversation_id

client = TestClient(app)

TRACE_ID = "0123456789abcdef0123456789abcdef"


@pytest.fixture(autouse=True)
def _mock_executor_for_contract_tests(monkeypatch, tmp_path):
    """HTTP 契约测试显式启用 MockExecutor（#1 默认真 AI 后，mock 仅显式 ``DLC_EXECUTOR=mock`` 启用）。

    契约测试需要确定性产物与四值业务状态，故统一走 mock；执行器工厂单测在用例体内
    显式覆盖 env（删除/设置），不受本 fixture 影响（用例体内操作后执行）。
    """
    monkeypatch.setenv("DLC_EXECUTOR", "mock")
    # 契约测试若经 agentProfile 显式走 openhands（test_run_stage_accepts_agent_profile），
    # 其 execute 会写执行轨迹日志；重定向到 tmp 防污染仓库 cwd 的 agent-traces/。
    monkeypatch.setenv("DLC_AGENT_TRACES_DIR", str(tmp_path / "agent-traces"))


def _valid_payload(**overrides):
    """合法请求体（与 generated.py StageContext/StageConfig 对齐）。"""
    payload = {
        "context": {
            "projectId": "proj-a",
            "stageId": "requirement",
            "stageInputs": [],
            "goalRef": "GR-001",
            "traceId": TRACE_ID,
        },
        "config": {
            "templateRef": {"id": "tpl-doc", "version": "v1.0.0"},
            "gates": [],
        },
    }
    for path, value in overrides.items():
        node = payload
        keys = path.split(".")
        for k in keys[:-1]:
            node = node[k]
        node[keys[-1]] = value
    return payload


# --------------------------------------------------------------------------
# POST /v1/stages/run —— 合法请求 → 确定性 StageResult
# --------------------------------------------------------------------------


def test_run_success_deterministic_conversation_id():
    payload = _valid_payload()
    r1 = client.post("/v1/stages/run", json=payload)
    r2 = client.post("/v1/stages/run", json=payload)

    assert r1.status_code == 200
    assert r2.status_code == 200

    b1, b2 = r1.json(), r2.json()
    assert b1["status"] == "SUCCESS"
    # 同 projectId/stageId（+goalRef）两次调用 → conversation_id 相同（幂等锚点）
    assert b1["conversationId"] == b2["conversationId"]
    # MockExecutor 全确定性：两次响应体完全一致
    assert b1 == b2
    # uuid5 形态：36 字符、5 段
    assert len(b1["conversationId"]) == 36
    assert len(b1["conversationId"].split("-")) == 5
    # 契约字段完整性
    assert b1["metrics"]["retries"] == 0
    assert b1["metrics"]["tokens"] >= 0
    assert b1["metrics"]["durationMs"] >= 0
    artifact = b1["artifacts"][0]
    assert artifact["stage"] == "requirement"
    assert len(artifact["checksum"]) == 64  # sha256 hexdigest
    assert artifact["metaHeader"]["based_on"]["conversationId"] == b1["conversationId"]


def test_run_conversation_id_matches_uuid5_derivation():
    """conversation_id == uuid5(namespace, f"{projectId}/{stageId}/{goalRef or ''}")。"""
    payload = _valid_payload()
    body = client.post("/v1/stages/run", json=payload).json()
    expected = generate_conversation_id("proj-a", "requirement", "GR-001")
    assert body["conversationId"] == expected


def test_run_conversation_id_differs_when_goal_ref_changes():
    """goalRef 不同 → conversation_id 不同（同一 stage 不同目标分支）。"""
    a = client.post(
        "/v1/stages/run", json=_valid_payload(**{"context.goalRef": "GR-001"})
    ).json()
    b = client.post(
        "/v1/stages/run", json=_valid_payload(**{"context.goalRef": "GR-002"})
    ).json()
    assert a["conversationId"] != b["conversationId"]


def test_run_goal_ref_none_and_empty_same_conversation_id():
    """goalRef 缺省与空串等价（幂等锚点稳定性）。"""
    payload_no_goal = _valid_payload()
    del payload_no_goal["context"]["goalRef"]
    payload_empty_goal = _valid_payload(**{"context.goalRef": ""})
    a = client.post("/v1/stages/run", json=payload_no_goal).json()
    b = client.post("/v1/stages/run", json=payload_empty_goal).json()
    assert a["conversationId"] == b["conversationId"]


# --------------------------------------------------------------------------
# POST /v1/stages/run —— schema 校验失败 → 422（AT-6：仅请求体校验失败映射 422）
# --------------------------------------------------------------------------


def test_run_schema_validation_422_missing_field():
    payload = _valid_payload()
    del payload["context"]["projectId"]  # 缺必填字段
    r = client.post("/v1/stages/run", json=payload)
    assert r.status_code == 422


def test_run_schema_validation_422_wrong_type():
    payload = _valid_payload()
    payload["config"]["gates"] = "not-a-list"  # 类型错误
    r = client.post("/v1/stages/run", json=payload)
    assert r.status_code == 422


def test_run_schema_validation_422_extra_field_forbidden():
    payload = _valid_payload()
    payload["context"]["bogus"] = "x"  # generated.py extra='forbid'
    r = client.post("/v1/stages/run", json=payload)
    assert r.status_code == 422


def test_run_schema_validation_422_bad_enum_and_pattern():
    # stageId 不在 StageId 枚举内
    r = client.post(
        "/v1/stages/run", json=_valid_payload(**{"context.stageId": "not-a-stage"})
    )
    assert r.status_code == 422
    # traceId 不满足 ^[0-9a-fA-F]{32}$
    r = client.post(
        "/v1/stages/run", json=_valid_payload(**{"context.traceId": "not-hex-trace"})
    )
    assert r.status_code == 422


# --------------------------------------------------------------------------
# AT-6：四值业务状态 HTTP 一律 200（GATE_BLOCKED 等非 4xx/5xx）
# --------------------------------------------------------------------------


@pytest.mark.parametrize(
    "status", ["FAILED", "GATE_BLOCKED", "NEEDS_REVIEW"]
)
def test_run_business_statuses_return_200(monkeypatch, status):
    monkeypatch.setenv("DLC_MOCK_RESULT_STATUS", status)
    r = client.post("/v1/stages/run", json=_valid_payload())
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == status
    assert body["conversationId"]
    assert body["metrics"]["retries"] == 0


def test_run_gate_blocked_carries_gate_report_not_failure():
    """GATE_BLOCKED（门禁拦截）与 FAILED（执行失败）严格分离（QC-05）。"""
    from app._contracts import Status1

    monkeypatch = pytest.MonkeyPatch()
    monkeypatch.setenv("DLC_MOCK_RESULT_STATUS", "GATE_BLOCKED")
    try:
        body = client.post("/v1/stages/run", json=_valid_payload()).json()
    finally:
        monkeypatch.undo()

    assert body["status"] == Status1.GATE_BLOCKED.value
    assert body["gateReport"]["decision"] == "block"
    assert body["failure"] is None  # 不携带 failure
    assert body["artifacts"] == []


# --------------------------------------------------------------------------
# GET /v1/health —— modelTemplate 断言（防模型连接漂移）
# --------------------------------------------------------------------------


def test_health_model_template_set(monkeypatch):
    monkeypatch.setenv("DLC_MODEL_TEMPLATE", "deepseek-v4-flash")
    r = client.get("/v1/health")
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert body["modelTemplate"] == "deepseek-v4-flash"
    assert body["version"]


def test_health_model_template_missing(monkeypatch):
    monkeypatch.delenv("DLC_MODEL_TEMPLATE", raising=False)
    r = client.get("/v1/health")
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert body["modelTemplate"] is None  # 缺失 → null 而非不健康
    assert body["version"]


# --------------------------------------------------------------------------
# POST /v1/stages/{id}/confirm —— 动作级确认（MVP 桩 → ack）
# --------------------------------------------------------------------------


def test_confirm_ack_with_body():
    r = client.post(
        "/v1/stages/requirement/confirm",
        json={"action": "approve", "actor": "qa-01"},
    )
    assert r.status_code == 200
    body = r.json()
    assert body["acknowledged"] is True
    assert body["stageId"] == "requirement"
    assert body["policy"] == "mvp-stub"
    assert body["timestamp"]


def test_confirm_ack_without_body():
    r = client.post("/v1/stages/develop/confirm")
    assert r.status_code == 200
    assert r.json()["acknowledged"] is True
    assert r.json()["stageId"] == "develop"


# --------------------------------------------------------------------------
# GET /v1/metrics/in-flight —— Phase 3 弹性伸缩采集（app/metrics.py）
# --------------------------------------------------------------------------


def test_metrics_in_flight_baseline_shape():
    """端点可达且字段齐全（in_flight 为当前并发计数，供 HPA 采集）。"""
    r = client.get("/v1/metrics/in-flight")
    assert r.status_code == 200
    body = r.json()
    assert set(body) == {
        "in_flight",
        "peak",
        "total",
        "max_concurrency",
        "utilization",
    }
    assert body["in_flight"] >= 0
    assert body["max_concurrency"] > 0
    assert 0.0 <= body["utilization"] <= 1.0


def test_metrics_in_flight_counts_run_and_returns_to_zero():
    """run_stage 以 inc/dec 包裹：执行中 in_flight 计数、完成后回落 0（total/peak 累加）。"""
    before = client.get("/v1/metrics/in-flight").json()
    r = client.post("/v1/stages/run", json=_valid_payload())
    assert r.status_code == 200
    after = client.get("/v1/metrics/in-flight").json()
    # 同步执行（线程池内同步 def）：请求返回时计数已回落
    assert after["in_flight"] == 0
    assert after["total"] == before["total"] + 1
    # 刚完成一次执行 → 峰值至少 1（进程级仪表跨用例累计，只做下界断言）
    assert after["peak"] >= 1
    assert after["max_concurrency"] == before["max_concurrency"]


def test_metrics_in_flight_max_concurrency_env(monkeypatch):
    """DLC_MAX_CONCURRENT_STAGES 覆盖并发上限（与信号量同源，HPA 阈值基准）。"""
    from app.metrics import InFlightGauge

    gauge = InFlightGauge(8)
    assert gauge.max_concurrency == 8
    assert gauge.snapshot()["max_concurrency"] == 8
    # env 读取路径（新实例构造时）
    monkeypatch.setenv("DLC_MAX_CONCURRENT_STAGES", "16")
    assert InFlightGauge().max_concurrency == 16
    # 废弃别名仍兜底（正式名未设置时）
    monkeypatch.delenv("DLC_MAX_CONCURRENT_STAGES", raising=False)
    monkeypatch.setenv("DLC_SIDECAR_MAX_CONCURRENCY", "12")
    assert InFlightGauge().max_concurrency == 12


# --------------------------------------------------------------------------
# 执行器单元测试
# --------------------------------------------------------------------------


def _models():
    """把合法 payload 解析为契约模型。"""
    from app._contracts import StageConfig, StageContext

    payload = _valid_payload()
    return (
        StageContext.model_validate(payload["context"]),
        StageConfig.model_validate(payload["config"]),
    )


def test_executor_factory_default_openhands(monkeypatch):
    """#1 默认真 AI：DLC_EXECUTOR 缺省 → OpenHandsExecutor（真 AI 即默认执行体）。"""
    from app.executor import get_executor
    from app.openhands_executor import OpenHandsExecutor

    monkeypatch.delenv("DLC_EXECUTOR", raising=False)
    assert isinstance(get_executor(), OpenHandsExecutor)


def test_executor_factory_mock_explicit(monkeypatch):
    """MockExecutor 仅显式 ``DLC_EXECUTOR=mock`` 才启用（测试/CI）。"""
    from app.executor import MockExecutor, get_executor

    monkeypatch.setenv("DLC_EXECUTOR", "mock")
    assert isinstance(get_executor(), MockExecutor)


def test_executor_factory_openhands(monkeypatch):
    from app.executor import get_executor
    from app.openhands_executor import OpenHandsExecutor

    monkeypatch.setenv("DLC_EXECUTOR", "openhands")
    assert isinstance(get_executor(), OpenHandsExecutor)


def test_register_executor_custom_and_unknown_fallback(monkeypatch):
    """插件化 #1：register_executor 注册即用；未知名字回退 openhands。"""
    from app import executor as executor_mod
    from app.openhands_executor import OpenHandsExecutor

    class _Marker:
        pass

    executor_mod.register_executor("custom-marker", _Marker)
    try:
        assert isinstance(executor_mod.get_executor("custom-marker"), _Marker)
    finally:
        executor_mod._EXECUTOR_REGISTRY.pop("custom-marker", None)

    monkeypatch.setenv("DLC_EXECUTOR", "definitely-unknown-executor")
    assert isinstance(executor_mod.get_executor(), OpenHandsExecutor)


def test_conversation_id_deterministic_unit():
    a = generate_conversation_id("p", "requirement", "GR-1")
    b = generate_conversation_id("p", "requirement", "GR-1")
    assert a == b
    assert generate_conversation_id("p", "requirement", "GR-1") != generate_conversation_id(
        "p", "requirement", "GR-2"
    )
    assert generate_conversation_id("p", "requirement", None) == generate_conversation_id(
        "p", "requirement", ""
    )


def test_safe_child_denies_sensitive_paths(tmp_path):
    """A6：产物内容端点拒绝读取 .git 元数据与凭据/私钥类文件。"""
    conv = "00000000-0000-0000-0000-000000000000"
    ws = tmp_path / "ws" / conv
    ws.mkdir(parents=True)
    (ws / ".env").write_text("SECRET=1", encoding="utf-8")
    (ws / ".git").mkdir()
    (ws / ".git" / "config").write_text("x", encoding="utf-8")
    (ws / "id_rsa").write_text("PRIVATE", encoding="utf-8")
    (ws / "ok.txt").write_text("ok", encoding="utf-8")

    with pytest.raises(ValueError):
        _safe_child(tmp_path / "ws", conv, ".env")
    with pytest.raises(ValueError):
        _safe_child(tmp_path / "ws", conv, ".git/config")
    with pytest.raises(ValueError):
        _safe_child(tmp_path / "ws", conv, "id_rsa")
    assert _safe_child(tmp_path / "ws", conv, "ok.txt").name == "ok.txt"


def test_run_stage_accepts_agent_profile():
    """段 A：StageContext.agentProfile（编排解析的 Agent Profile 决议）进 schema，200。"""
    payload = _valid_payload(
        **{
            "context.agentProfile": {
                "profileId": "openhands-deepseek-v4-pro",
                "agentId": "openhands",
                "modelId": "openai/deepseek-v4-pro#oai",
            }
        }
    )
    r = client.post("/v1/stages/run", json=payload)
    assert r.status_code == 200


def test_get_executor_injects_model_via_exec_params(monkeypatch):
    """段 A：ExecParams.model_id 注入执行体 llm_model；mock 无该属性不崩溃。"""
    from app import executor as executor_mod

    monkeypatch.setenv("DLC_EXECUTOR", "openhands")
    exe = executor_mod.get_executor(
        "openhands", executor_mod.ExecParams(model_id="openai/foo-model#oai")
    )
    assert exe.llm_model == "openai/foo-model#oai"

    mock = executor_mod.get_executor(
        "mock", executor_mod.ExecParams(model_id="openai/foo-model#oai")
    )
    assert not hasattr(mock, "llm_model")
