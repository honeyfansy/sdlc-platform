"""G-14 工具链 L1 桥接测试（WBS 4.8）：POST /v1/gate/l1 + POST /v1/gate/pr-report。

覆盖：
- 合法产物（contractVersion='v1' / '1.x'）→ L1 全过
- metaHeader 缺字段 → violation（缺失即违规）
- 坏 contractVersion（'v2'/'latest'/'abc'/缺失）→ 拦截（G-12 主版本比较）
- pr-report 返回含「AI 预检报告」的 Markdown（stageId/产物数/违规清单/结论）
- L1 版本兼容纯函数 is_contract_version_compatible（对齐 orc-gate l1.ts）
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app.gate import (
    build_pr_report,
    is_contract_version_compatible,
    run_l1_check,
)
from app.main import app

client = TestClient(app)


def _artifact(artifact_id: str = "art-1", meta: dict | None = None, **extra) -> dict:
    """构造产物 dict（合法 metaHeader 默认值，meta 覆盖整体替换）。"""
    artifact = {
        "artifactId": artifact_id,
        "type": "doc",
        "stage": "requirement",
        "version": "v1",
        "uri": "mock://artifacts/req/art-1",
        "checksum": "0" * 64,
        "metaHeader": {
            "type": "doc",
            "stage": "requirement",
            "generated_at": "2025-06-01T00:00:00Z",
            "contractVersion": "v1",
            "based_on": {"projectId": "proj-a"},
        },
    }
    if meta is not None:
        artifact["metaHeader"] = meta
    artifact.update(extra)
    return artifact


def _payload(artifacts: list[dict], stage_id: str = "requirement", meta_header=None) -> dict:
    payload: dict = {"stageId": stage_id, "artifacts": artifacts}
    if meta_header is not None:
        payload["metaHeader"] = meta_header
    return payload


# --------------------------------------------------------------------------
# 纯函数：is_contract_version_compatible（对齐 @dlc/orc-gate l1.ts G-12 语义）
# --------------------------------------------------------------------------


@pytest.mark.parametrize(
    "declared,current,expected",
    [
        ("v1", "v1", True),
        ("1.0.0", "v1", True),
        ("1.2.3", "v1", True),
        ("v1.3.2", "v1", True),
        ("v2", "v1", False),
        ("2.0.0", "v1", False),
        ("v0", "v1", False),
        ("", "v1", False),
        ("latest", "v1", False),
        ("abc", "v1", False),
        ("v1", "v2", False),
    ],
)
def test_is_contract_version_compatible(declared, current, expected):
    assert is_contract_version_compatible(declared, current) is expected


# --------------------------------------------------------------------------
# POST /v1/gate/l1 —— 合法产物全过
# --------------------------------------------------------------------------


def test_l1_all_valid_artifacts_pass():
    meta2 = _artifact()["metaHeader"]
    meta2["contractVersion"] = "1.2.3"
    meta3 = _artifact()["metaHeader"]
    meta3["contractVersion"] = "v1.3.2"
    artifacts = [
        _artifact("art-1"),
        _artifact("art-2", meta=meta2),
        _artifact("art-3", meta=meta3),
    ]
    r = client.post("/v1/gate/l1", json=_payload(artifacts))
    assert r.status_code == 200
    body = r.json()
    assert body["passed"] is True
    assert body["violations"] == []
    assert "通过" in body["report"]
    assert body["report"].startswith("L1 门禁：stage=requirement")


def test_l1_empty_artifacts_pass():
    r = client.post("/v1/gate/l1", json=_payload([]))
    assert r.status_code == 200
    assert r.json()["passed"] is True
    assert r.json()["violations"] == []


# --------------------------------------------------------------------------
# POST /v1/gate/l1 —— 缺字段违规（缺失即 violation）
# --------------------------------------------------------------------------


@pytest.mark.parametrize("missing", ["type", "stage", "generated_at", "contractVersion"])
def test_l1_missing_meta_field_is_violation(missing):
    meta = _artifact()["metaHeader"]
    del meta[missing]
    r = client.post("/v1/gate/l1", json=_payload([_artifact(meta=meta)]))
    assert r.status_code == 200
    body = r.json()
    assert body["passed"] is False
    assert any(f"缺少必填字段 '{missing}'" in v for v in body["violations"])


def test_l1_missing_metaheader_is_violation():
    artifact = _artifact()
    del artifact["metaHeader"]
    r = client.post("/v1/gate/l1", json=_payload([artifact]))
    body = r.json()
    assert body["passed"] is False
    assert any("metaHeader 缺失" in v for v in body["violations"])


def test_l1_empty_string_field_is_violation():
    meta = _artifact()["metaHeader"]
    meta["contractVersion"] = ""
    r = client.post("/v1/gate/l1", json=_payload([_artifact(meta=meta)]))
    body = r.json()
    assert body["passed"] is False
    assert any("contractVersion' 非空" in v for v in body["violations"])


# --------------------------------------------------------------------------
# POST /v1/gate/l1 —— 坏 contractVersion 拦截（G-12 主版本比较）
# --------------------------------------------------------------------------


@pytest.mark.parametrize("bad", ["v2", "2.0.0", "v0", "latest", "abc"])
def test_l1_bad_contract_version_blocked(bad):
    meta = _artifact()["metaHeader"]
    meta["contractVersion"] = bad
    r = client.post("/v1/gate/l1", json=_payload([_artifact(meta=meta)]))
    body = r.json()
    assert body["passed"] is False
    assert any("不兼容" in v for v in body["violations"])


def test_l1_prefixed_version_same_major_passes():
    """'v1.x-beta' 主版本=1 → 兼容（对齐 orc-gate 版本主号提取，只比较主版本号）。"""
    meta = _artifact()["metaHeader"]
    meta["contractVersion"] = "v1.x-beta"
    r = client.post("/v1/gate/l1", json=_payload([_artifact(meta=meta)]))
    body = r.json()
    assert body["passed"] is True
    assert body["violations"] == []


def test_l1_missing_contract_version_violation():
    """contractVersion 缺失 = 必填字段缺失（同时不产生误报的『不兼容』）。"""
    meta = _artifact()["metaHeader"]
    del meta["contractVersion"]
    r = client.post("/v1/gate/l1", json=_payload([_artifact(meta=meta)]))
    body = r.json()
    assert body["passed"] is False
    assert any("缺少必填字段 'contractVersion'" in v for v in body["violations"])
    assert not any("不兼容" in v for v in body["violations"])


def test_l1_generated_at_invalid_datetime_violation():
    meta = _artifact()["metaHeader"]
    meta["generated_at"] = "not-a-date"
    r = client.post("/v1/gate/l1", json=_payload([_artifact(meta=meta)]))
    body = r.json()
    assert body["passed"] is False
    assert any("generated_at 非法 date-time" in v for v in body["violations"])


def test_l1_deterministic_same_input_same_output():
    payload = _payload([_artifact(), _artifact("art-2", meta={"contractVersion": "v2"})])
    a = client.post("/v1/gate/l1", json=payload).json()
    b = client.post("/v1/gate/l1", json=payload).json()
    assert a == b


def test_l1_missing_stage_id_schema_422():
    r = client.post("/v1/gate/l1", json={"artifacts": []})
    assert r.status_code == 422


def test_l1_artifacts_wrong_type_422():
    r = client.post("/v1/gate/l1", json=_payload("not-a-list"))
    assert r.status_code == 422


# --------------------------------------------------------------------------
# POST /v1/gate/pr-report —— AI 预检报告 Markdown
# --------------------------------------------------------------------------


def test_pr_report_ok_markdown_contains_expected_sections():
    artifacts = [_artifact("art-1"), _artifact("art-2")]
    r = client.post("/v1/gate/pr-report", json=_payload(artifacts, meta_header={"flow": "requirement"}))
    assert r.status_code == 200
    md = r.json()["markdown"]
    assert "AI 预检报告" in md
    assert "`requirement`" in md          # stageId
    assert "**产物数**: 2" in md
    assert "✅ 通过" in md
    assert "可作人工 PR 评审参考" in md
    assert "metaHeader" in md     # 流水线级头信息透传


def test_pr_report_failure_lists_violations():
    artifacts = [_artifact("art-1"), _artifact("art-2", meta={"contractVersion": "v2"})]
    r = client.post("/v1/gate/pr-report", json=_payload(artifacts))
    md = r.json()["markdown"]
    assert "❌ 未通过" in md
    assert "产物契约版本" in md
    assert "art-2" in md
    assert "可作人工 PR 评审参考" in md


def test_pr_report_deterministic():
    payload = _payload([_artifact(), _artifact("art-2", meta={"contractVersion": "v2"})])
    a = client.post("/v1/gate/pr-report", json=payload).json()["markdown"]
    b = client.post("/v1/gate/pr-report", json=payload).json()["markdown"]
    assert a == b


# --------------------------------------------------------------------------
# 纯函数：run_l1_check / build_pr_report（单元级）
# --------------------------------------------------------------------------


def test_run_l1_check_unit():
    passed, violations = run_l1_check("requirement", [_artifact()])
    assert passed is True
    assert violations == []

    meta = _artifact()["metaHeader"]
    meta["contractVersion"] = "v2"
    passed, violations = run_l1_check("requirement", [_artifact(meta=meta)])
    assert passed is False
    assert len(violations) == 1
    assert "不兼容" in violations[0]


def test_build_pr_report_unit_empty_ok():
    md = build_pr_report("requirement", [])
    assert "AI 预检报告" in md
    assert "**产物数**: 0" in md
    assert "- （无）" in md
