"""ci_build —— OpenHandsExecutor 的 CI 构建集成（缺口⑯）。

**CI（构建）融入开发/测试阶段**：dev/test（及 cicd，即 ``_CODE_STAGES``）阶段在 AI
产物生成后，按架构 schema（``ArchitectureSchema.buildCommand``）定义的构建命令执行
构建；构建失败（非零退出码）→ 契约 FAILED（``failure.code='CI_BUILD_FAILED'``）。
**CD 暂不做**（缺口⑯ 只融入 CI 构建，不涉及部署）。

buildCommand 来源（MVP 分层，代码见 :func:`resolve_build_command`）：
1. **优先**解析 ``StageContext.documents`` 中的架构/设计文档 —— content 为 JSON 时
   用 ``ArchitectureSchema.model_validate_json`` 解析出 ``buildCommand``
   （与 git_workspace 的 repo/branch 解析共用 :func:`git_workspace.parse_arch_document`，
   同一套识别与校验逻辑）；
2. **回退**环境变量 ``DLC_BUILD_COMMAND``。

无 buildCommand → 返回 None，调用方**跳过构建（不阻断）**；完整架构 schema 结构化
接线（StageContext 直接暴露 ArchitectureSchema 字段）留阶段 2b。

实现约束：
- 构建用 **subprocess 调 shell 命令**（Python 标准库，不引第三方库），在产物所在
  目录（workspace 或沙箱）执行；
- 构建失败抛 :class:`BuildError`（阻断阶段：配置了 buildCommand 却构建失败 → 契约
  FAILED，与 git clone 失败的折叠语义一致）；
- 超时（TimeoutExpired）/命令缺失（OSError）也统一折叠为 :class:`BuildError`。
"""

from __future__ import annotations

import logging
import os
import subprocess
from pathlib import Path

from ._contracts import ArchitectureSchema, StageContext
from .git_workspace import parse_arch_document

logger = logging.getLogger(__name__)

_BUILD_CMD_ENV = "DLC_BUILD_COMMAND"

# 构建命令超时（秒）：构建可能比 git 命令久（编译/打包），放宽到 10 分钟。
_BUILD_TIMEOUT_S = 600


class BuildError(Exception):
    """构建命令失败（非 0 退出/超时/命令缺失 → 折叠为契约 FAILED，不穿透路由）。"""


def resolve_build_command(context: StageContext) -> str | None:
    """buildCommand 来源（#6 架构 schema 直通，分层）：

    1. **优先**：``context.archSchema``（StageContext 直接暴露 ArchitectureSchema 的 buildCommand）；
    2. **回退**：遍历 ``context.documents`` 找架构/设计文档（content 为 JSON 时解析）；
    3. **回退**：环境变量 ``DLC_BUILD_COMMAND``。

    返回 None 表示未配置构建命令 → 调用方跳过构建（不阻断阶段）。
    """
    arch = getattr(context, "archSchema", None)
    if arch is not None and getattr(arch, "buildCommand", None):
        return arch.buildCommand
    for doc in context.documents or []:
        parsed = parse_arch_document(doc)
        if parsed is not None and parsed.buildCommand:
            return parsed.buildCommand
    return os.environ.get(_BUILD_CMD_ENV)


def run_build(command: str, cwd: Path) -> None:
    """在产物所在目录执行构建命令（``subprocess`` 调 shell，标准库）。

    - 非 0 退出/超时/命令缺失抛 :class:`BuildError`（reason 含 stderr 摘要，
      与 ``GitError`` 的失败语义一致）；
    - 成功（rc=0）只记日志，不返回值。
    """
    try:
        proc = subprocess.run(
            command,
            shell=True,
            capture_output=True,
            text=True,
            cwd=str(cwd),
            timeout=_BUILD_TIMEOUT_S,
        )
    except subprocess.TimeoutExpired as exc:
        raise BuildError(f"构建超时（>{_BUILD_TIMEOUT_S}s）：{command[:200]}") from exc
    except OSError as exc:
        raise BuildError(f"构建命令执行失败（shell 可用？）：{exc}") from exc
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout).strip()[-300:]
        raise BuildError(f"构建失败 rc={proc.returncode}: {detail}")
    logger.info("CI 构建成功（rc=0）：%s", command[:200])
