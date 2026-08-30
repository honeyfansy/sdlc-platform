"""G-14 工具链 L1 桥接 —— 门禁封装为流水线 stage + PR 评论预检报告（WBS 4.8）。

零契约变更：本模块只消费「产物 dict」的 metaHeader，不依赖 generated.py 契约模型。
流水线可把 ``POST /v1/gate/l1`` 当作一个 stage 调用——失败仅标记（passed=false +
violations），是否阻断由流水线 stage 配置决定（「门禁封装为流水线 stage：失败仅标记
或条件阻断」）。

L1 脚本级检查（MVP 确定性检查，语义对齐 ``@dlc/orc-gate`` 的 l1.ts）：
- 每产物 metaHeader 必含 ``type`` / ``stage`` / ``generated_at`` / ``contractVersion``
  四字段，缺失即 violation；
- contractVersion 主版本解析（``isContractVersionCompatible`` 语义）：'v1'/'1.x' 主版本
  号一致视为兼容，其他（'v2'/'latest'/'abc'）或缺失视为不兼容——门禁只严不松，
  防个人工具版本漂移；
- generated_at 必须可解析为 date-time（语义兜底，对齐 orc-gate ``isValidDateTime``）。

纯函数、确定性：相同输入 → 相同输出（供流水线 stage 幂等重放）。
"""

from __future__ import annotations

import json
import re
from datetime import datetime

# L1 必检的 metaHeader 四字段（MVP 确定性检查）。
L1_REQUIRED_META_FIELDS = ("type", "stage", "generated_at", "contractVersion")

# 当前契约版本（对齐 @dlc/contracts 的 CONTRACT_VERSION='v1'，主版本=1）。
CURRENT_CONTRACT_VERSION = "v1"

# 版本主号提取：'v1'/'v2' → 1/2；'1.0.0'/'2.3.4' → 1/2；无前导整数 → None。
_VERSION_MAJOR_RE = re.compile(r"^v?(\d+)")


def extract_major_version(value: str) -> int | None:
    """提取版本主号（G-12 语义）：'v1'/'1.2.3' → 1；无前导整数 → None。"""
    match = _VERSION_MAJOR_RE.search(value.strip())
    return int(match.group(1)) if match else None


def is_contract_version_compatible(
    declared: str, current: str = CURRENT_CONTRACT_VERSION
) -> bool:
    """G-12 契约版本兼容判定：声明版本与当前版本主版本号相同即兼容。

    主版本不同或任一无法解析 → 不兼容（门禁只严不松，防个人工具版本漂移）。
    """
    declared_major = extract_major_version(declared)
    current_major = extract_major_version(current)
    if declared_major is None or current_major is None:
        return False
    return declared_major == current_major


def _is_non_empty_str(value: object) -> bool:
    return isinstance(value, str) and len(value) > 0


def _is_valid_datetime(value: object) -> bool:
    """RFC3339/ISO-8601 date-time 是否可解析（语义兜底，对齐 orc-gate isValidDateTime）。"""
    if not isinstance(value, str) or not value:
        return False
    try:
        datetime.fromisoformat(value.replace("Z", "+00:00"))
        return True
    except ValueError:
        return False


def run_l1_check(stage_id: str, artifacts: list[dict]) -> tuple[bool, list[str]]:
    """L1 脚本级检查：逐产物校验 metaHeader 四字段 + contractVersion 主版本兼容。

    返回 ``(passed, violations)``。纯函数、确定性：任一产物任一检查不过 → passed=False，
    violations 携带产物级明细（含 stageId 上下文，便于流水线 stage 定位）。
    """
    violations: list[str] = []
    for index, artifact in enumerate(artifacts):
        if not isinstance(artifact, dict):
            violations.append(f"[{stage_id}] artifact[{index}]: 产物必须是对象")
            continue
        aid = artifact.get("artifactId") or f"artifact[{index}]"

        meta = artifact.get("metaHeader")
        if not isinstance(meta, dict):
            violations.append(f"[{stage_id}] {aid}: metaHeader 缺失")
            continue

        # ---- metaHeader 四必填字段（缺失即 violation）----
        for field in L1_REQUIRED_META_FIELDS:
            value = meta.get(field)
            if field not in meta:
                violations.append(f"[{stage_id}] {aid}: metaHeader 缺少必填字段 '{field}'")
            elif not _is_non_empty_str(value):
                violations.append(f"[{stage_id}] {aid}: metaHeader '{field}' 非空")

        # ---- G-12 契约版本：主版本不一致/无法解析 → 不兼容 ----
        contract_version = meta.get("contractVersion")
        if _is_non_empty_str(contract_version) and not is_contract_version_compatible(
            contract_version
        ):
            violations.append(
                f"[{stage_id}] {aid}: 产物契约版本 {contract_version!r} "
                f"与当前 {CURRENT_CONTRACT_VERSION} 不兼容"
            )

        # ---- generated_at 语义兜底（有值但不可解析 → violation）----
        generated_at = meta.get("generated_at")
        if _is_non_empty_str(generated_at) and not _is_valid_datetime(generated_at):
            violations.append(f"[{stage_id}] {aid}: metaHeader.generated_at 非法 date-time")

    return len(violations) == 0, violations


def summarize_l1(
    stage_id: str, artifact_count: int, passed: bool, violations: list[str]
) -> str:
    """L1 判定的一句话摘要（``POST /v1/gate/l1`` 响应的 report 字段）。"""
    verdict = "通过" if passed else f"未通过（{len(violations)} 项违规）"
    return f"L1 门禁：stage={stage_id}，产物 {artifact_count} 个，{verdict}"


def build_pr_report(
    stage_id: str, artifacts: list[dict], meta_header: dict | None = None
) -> str:
    """生成「AI 预检报告」Markdown（供流水线贴到 PR 评论区，WBS 4.8）。

    含 stageId、产物数、L1 通过/违规清单、结论「可作人工 PR 评审参考」。
    纯函数、确定性：相同输入 → 相同 Markdown（PR 评论可幂等重贴）。
    """
    passed, violations = run_l1_check(stage_id, artifacts)
    lines = [
        "## AI 预检报告（L1 门禁 · 流水线 stage 桥接，WBS 4.8）",
        "",
        f"- **stageId**: `{stage_id}`",
        f"- **产物数**: {len(artifacts)}",
        f"- **L1 判定**: {'✅ 通过' if passed else '❌ 未通过'}",
    ]
    if meta_header:
        header_json = json.dumps(meta_header, ensure_ascii=False, sort_keys=True)
        lines.append(f"- **metaHeader**: `{header_json}`")
    lines.extend(["", "### 违规清单"])
    if violations:
        lines.extend(f"- {v}" for v in violations)
    else:
        lines.append("- （无）")
    lines.extend(
        [
            "",
            "### 结论",
            "本报告由 sidecar L1 门禁生成，可作人工 PR 评审参考"
            "（L1 失败仅标记，是否阻断由流水线 stage 配置决定）。",
        ]
    )
    return "\n".join(lines)
