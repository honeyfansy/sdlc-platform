"""Phase 4 AI 调用层限流：in-flight 并发信号量测试。

覆盖：
- ConcurrencyLimiter：acquire 到上限后 try_acquire=False，release 释放槽位；
- 环境变量 DLC_MAX_CONCURRENT_STAGES：默认 4 / 显式覆盖 / 非法值回退默认；
- HTTP 层：并发满时 POST /v1/stages/run → 429 + Retry-After（协议层，非业务 200）。
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app.concurrency import ConcurrencyLimiter, get_stage_limiter, reset_stage_limiter
from app.main import app

client = TestClient(app)

TRACE_ID = "0123456789abcdef0123456789abcdef"


def _valid_payload(**overrides):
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
# ConcurrencyLimiter 单元
# --------------------------------------------------------------------------


def test_limiter_acquires_up_to_max_then_blocks():
    limiter = ConcurrencyLimiter(2)
    assert limiter.try_acquire() is True
    assert limiter.try_acquire() is True
    assert limiter.try_acquire() is False  # 满
    limiter.release()
    assert limiter.try_acquire() is True  # 释放后恢复


def test_limiter_rejects_non_positive_max():
    with pytest.raises(ValueError):
        ConcurrencyLimiter(0)
    with pytest.raises(ValueError):
        ConcurrencyLimiter(-1)


def test_limiter_max_concurrent_exposed():
    assert ConcurrencyLimiter(4).max_concurrent == 4


# --------------------------------------------------------------------------
# 环境变量 → 进程级信号量
# --------------------------------------------------------------------------


def test_stage_limiter_env_default_is_4(monkeypatch):
    reset_stage_limiter()
    monkeypatch.delenv("DLC_MAX_CONCURRENT_STAGES", raising=False)
    try:
        assert get_stage_limiter().max_concurrent == 4
    finally:
        reset_stage_limiter()


def test_stage_limiter_env_override(monkeypatch):
    reset_stage_limiter()
    monkeypatch.setenv("DLC_MAX_CONCURRENT_STAGES", "2")
    try:
        assert get_stage_limiter().max_concurrent == 2
    finally:
        reset_stage_limiter()


def test_stage_limiter_env_invalid_falls_back_to_default(monkeypatch):
    reset_stage_limiter()
    monkeypatch.setenv("DLC_MAX_CONCURRENT_STAGES", "abc")
    try:
        assert get_stage_limiter().max_concurrent == 4
    finally:
        reset_stage_limiter()


# --------------------------------------------------------------------------
# HTTP 层：并发满 → 429 + Retry-After
# --------------------------------------------------------------------------


def test_run_stage_returns_429_when_concurrency_limit_reached(monkeypatch):
    """占满唯一槽位后 POST /v1/stages/run → 429（协议层），不进入执行器。"""
    reset_stage_limiter()
    monkeypatch.setenv("DLC_MAX_CONCURRENT_STAGES", "1")
    limiter = get_stage_limiter()
    assert limiter.try_acquire() is True  # 占满唯一槽位
    try:
        resp = client.post("/v1/stages/run", json=_valid_payload())
        assert resp.status_code == 429
        assert resp.headers.get("retry-after") is not None
        body = resp.json()
        assert body["ok"] is False
        assert body["error"]["name"] == "ConcurrencyLimitError"
        assert "并发" in body["error"]["message"]
    finally:
        limiter.release()
        reset_stage_limiter()


def test_run_stage_ok_when_slot_available(monkeypatch):
    """有槽位时正常执行（并发未满不误伤），业务状态仍 200。"""
    monkeypatch.setenv("DLC_EXECUTOR", "mock")
    reset_stage_limiter()
    monkeypatch.setenv("DLC_MAX_CONCURRENT_STAGES", "1")
    try:
        resp = client.post("/v1/stages/run", json=_valid_payload())
        assert resp.status_code == 200
        assert resp.json()["status"] == "SUCCESS"
    finally:
        reset_stage_limiter()
