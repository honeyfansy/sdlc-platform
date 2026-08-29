"""冻结契约只读接入（架构红线：不修改 contracts 包、不复制手改生成物）。

通过 ``sys.path.insert`` 直接引用
``packages/contracts/src/generated/generated.py``（pydantic v2 生成物，冻结），
本包内统一从 :mod:`app._contracts` 导入契约模型。
"""

from __future__ import annotations

import sys
from pathlib import Path

# app/_contracts.py → ../../contracts/src/generated（相对本文件固定）
_GENERATED_DIR = (
    Path(__file__).resolve().parent.parent.parent / "contracts" / "src" / "generated"
)
if str(_GENERATED_DIR) not in sys.path:
    sys.path.insert(0, str(_GENERATED_DIR))

# noqa: E402 —— sys.path 注入必须在 import 之前完成
from generated import (  # noqa: E402,F401
    ArtifactRef,
    Decision,
    DecidedBy,
    Failure,
    GateReport,
    L21,
    MetaHeader,
    Metrics,
    StageConfig,
    StageContext,
    StageResult,
    Status1,
    Type,
)

__all__ = [
    "ArtifactRef",
    "Decision",
    "DecidedBy",
    "Failure",
    "GateReport",
    "L21",
    "MetaHeader",
    "Metrics",
    "StageConfig",
    "StageContext",
    "StageResult",
    "Status1",
    "Type",
]
