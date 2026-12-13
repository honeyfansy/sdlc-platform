"""冻结契约只读接入（架构红线：不修改 contracts 包、不复制手改生成物）。

通过 ``sys.path.insert`` 直接引用
``packages/contracts/src/generated/generated.py``（pydantic v2 生成物，冻结），
本包内统一从 :mod:`app._contracts` 导入契约模型。
"""

from __future__ import annotations

import enum
import sys
from pathlib import Path

# app/_contracts.py → ../../contracts/src/generated（相对本文件固定）
_GENERATED_DIR = (
    Path(__file__).resolve().parent.parent.parent / "contracts" / "src" / "generated"
)
if str(_GENERATED_DIR) not in sys.path:
    sys.path.insert(0, str(_GENERATED_DIR))

# noqa: E402 —— sys.path 注入必须在 import 之前完成
import generated as _generated  # noqa: E402
from generated import (  # noqa: E402,F401
    ArchitectureSchema,
    ArtifactRef,
    Decision,
    DecidedBy,
    Failure,
    GateReport,
    GitRef,
    L21,
    MetaHeader,
    Metrics,
    PromptPack,
    StageConfig,
    StageContext,
    StageResult,
    TestCodeIntent,
    Type,
)
from pydantic import BaseModel


def _result_status_enum() -> type[enum.Enum]:
    """按成员内容定位 StageResult.status 枚举（不依赖 dmcg 的自动编号类名）。

    generated.py 里多个内联 ``status`` 枚举会被 datamodel-code-generator 编号为
    ``Status/Status1/Status2…``，编号顺序随 schema 聚合顺序漂移（历史 bug：新增 schema
    后 ``Status1`` 从 StageResult.status 漂移成 stage-state.status）。Sidecar 代码对
    ``Status1.SUCCESS`` 的绑定必须稳健，故按「唯一含 SUCCESS/FAILED/GATE_BLOCKED/
    NEEDS_REVIEW 的枚举」定位，避免脆弱的类名耦合。
    """
    for name in dir(_generated):
        obj = getattr(_generated, name)
        if isinstance(obj, type) and issubclass(obj, enum.Enum):
            members = set(obj.__members__)
            if {"SUCCESS", "FAILED", "GATE_BLOCKED", "NEEDS_REVIEW"} <= members:
                return obj
    raise ImportError("generated.py 缺少 StageResult status 枚举（SUCCESS/FAILED/…）")


# 契约里代码用到的「执行结果状态」枚举（StageResult.status）的稳定别名。
Status1 = _result_status_enum()


class SandboxConfig(BaseModel):
    """G-16 沙箱只读配置（sidecar 本地可选字段，**非** generated.py 契约）。

    语义（WBS 5.6）：AI 执行默认只读工作区，写文件仅限沙箱
    （``DLC_WORKSPACE_READONLY=1`` / ``sandboxRoot``），防 AI 越权写生产文件。

    - ``readOnly``：AI 执行工作区是否只读。默认 False（保持 executor 原行为）；
      True 时执行体把可写根限定到 sandboxRoot，工作区本体只读。
      也可用环境变量 ``DLC_WORKSPACE_READONLY=1`` 开启（构造参数优先）。
    - ``sandboxRoot``：可写根（沙箱）目录，产物只允许落在此目录下。
      默认 ``/tmp/dlc-sandbox``，可用环境变量 ``DLC_SANDBOX_ROOT`` 覆盖。

    与 TS 侧 ``workspace.readOnly`` / ``sandboxRoot`` 字段一一对应（本包为 Python 侧
    等价声明，不改 contracts schema）。
    """

    readOnly: bool = False
    sandboxRoot: str = "/tmp/dlc-sandbox"


__all__ = [
    "ArchitectureSchema",
    "ArtifactRef",
    "Decision",
    "DecidedBy",
    "Failure",
    "GateReport",
    "GitRef",
    "L21",
    "MetaHeader",
    "Metrics",
    "SandboxConfig",
    "StageConfig",
    "StageContext",
    "StageResult",
    "Status1",
    "Type",
]
