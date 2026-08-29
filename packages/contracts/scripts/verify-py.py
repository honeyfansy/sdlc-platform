#!/usr/bin/env python3
"""S0-2 三端生成链 — Python 端验证：用生成的 pydantic 模型解析 sample StageResult

运行：python3 scripts/verify-py.py（npm run validate:py）
依赖：src/generated/generated.py（npm run generate:py 产物）+ pydantic v2
"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from src.generated.generated import StageResult  # noqa: E402


def main() -> int:
    samples = ROOT / "src" / "samples"

    # 1) 合法样本：pydantic 必须成功解析
    sample = json.loads((samples / "stage-result.sample.json").read_text(encoding="utf-8"))
    sr = StageResult.model_validate(sample)
    assert sr.status.value == "SUCCESS", f"status={sr.status}"
    assert len(sr.artifacts) == 1
    assert sr.artifacts[0].metaHeader.contractVersion == "v1"
    assert sr.metrics.tokens == 1234
    assert sr.gateReport.decision.value == "pass"
    print(f"[verify-py] OK: StageResult pydantic 解析成功 "
          f"status={sr.status.value} artifacts={len(sr.artifacts)} tokens={sr.metrics.tokens}")

    # 2) JSON 往返（model_dump mode=json）仍满足契约
    dumped = sr.model_dump(mode="json")
    StageResult.model_validate(dumped)
    print("[verify-py] OK: model_dump(mode=json) 往返校验通过")

    # 3) 非法样本：pydantic 必须拒绝
    invalid = json.loads((samples / "stage-result.invalid.sample.json").read_text(encoding="utf-8"))
    try:
        StageResult.model_validate(invalid)
    except Exception as exc:  # noqa: BLE001 - 校验失败类型多样（ValidationError 等）
        print(f"[verify-py] OK: 非法样本被 pydantic 拒绝（{type(exc).__name__}）")
        return 0
    print("[verify-py] ERROR: 非法样本未被 pydantic 拒绝")
    return 1


if __name__ == "__main__":
    sys.exit(main())
