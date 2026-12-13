"""取消登记表与 /v1/stages/{id}/cancel 端点（ADR-015 P0）。

这里只测侧车的职责边界：**让远端执行体停下来**。阶段算不算失败、要不要重做由编排层决定，
所以本文件不断言 StageResult 的失败码。
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app import cancellation
from app.main import app

client = TestClient(app)


@pytest.fixture(autouse=True)
def _clean_registry():
    cancellation.reset_for_tests()
    yield
    cancellation.reset_for_tests()


def test_register_then_cancel_by_conversation_id():
    cancellation.register("conv-1", "develop")
    assert cancellation.is_cancel_requested("conv-1") is False

    hit = cancellation.request_cancel(conversation_id="conv-1")

    assert hit == ["conv-1"]
    assert cancellation.is_cancel_requested("conv-1") is True


def test_cancel_by_stage_id_hits_all_runs_of_that_stage():
    cancellation.register("conv-a", "develop")
    cancellation.register("conv-b", "develop")
    cancellation.register("conv-c", "test")

    hit = sorted(cancellation.request_cancel(stage_id="develop"))

    assert hit == ["conv-a", "conv-b"]
    assert cancellation.is_cancel_requested("conv-c") is False


def test_cancel_without_target_is_noop():
    """两个参数都不给 → 不命中任何 run（防「一键全停」误伤）。"""
    cancellation.register("conv-1", "develop")

    assert cancellation.request_cancel() == []
    assert cancellation.is_cancel_requested("conv-1") is False


def test_cancel_is_idempotent_and_survives_repeated_register():
    cancellation.register("conv-1", "develop")
    cancellation.request_cancel(conversation_id="conv-1")

    # 重复登记（同 run 重入）不能清掉已有取消标记
    cancellation.register("conv-1", "develop")
    assert cancellation.is_cancel_requested("conv-1") is True


def test_unregister_clears_flag():
    cancellation.register("conv-1", "develop")
    cancellation.request_cancel(conversation_id="conv-1")

    cancellation.unregister("conv-1")

    assert cancellation.is_cancel_requested("conv-1") is False
    assert "conv-1" not in cancellation.in_flight()


def test_endpoint_acknowledges_even_without_hit():
    """执行已结束 / run 在别的副本上 → 仍然是 ack（调用方不需要重试）。"""
    resp = client.post("/v1/stages/develop/cancel", json={"conversationId": "conv-missing"})

    assert resp.status_code == 200
    body = resp.json()
    assert body["acknowledged"] is True
    assert body["stageId"] == "develop"
    assert body["canceled"] == []


def test_endpoint_cancels_registered_run():
    cancellation.register("conv-1", "develop")

    resp = client.post("/v1/stages/develop/cancel", json={"conversationId": "conv-1"})

    assert resp.status_code == 200
    assert resp.json()["canceled"] == ["conv-1"]
    assert cancellation.is_cancel_requested("conv-1") is True


def test_endpoint_without_body_falls_back_to_stage_id():
    """人工在 UI 上按阶段取消、编排层还没算出 conversationId 时的兜底路径。"""
    cancellation.register("conv-1", "develop")

    resp = client.post("/v1/stages/develop/cancel")

    assert resp.status_code == 200
    assert resp.json()["canceled"] == ["conv-1"]