"""ci_build —— OpenHandsExecutor 的 CI 构建集成（缺口⑯）。

**CI（构建）融入开发/测试阶段**：develop/test（即 ``configured_code_stages`` 缺省）
阶段在 AI
产物生成后，按架构 schema（``ArchitectureSchema.buildCommand``）定义的构建命令执行
构建；构建失败（非零退出码）→ 契约 FAILED（``failure.code='CI_BUILD_FAILED'``）。
**CD 暂不做**（缺口⑯ 只融入 CI 构建，不涉及部署）。

buildCommand 来源（分层，代码见 :func:`resolve_build_command_sourced`）：
1. ``context.archSchema.buildCommand``（编排层已结构化校验，可信）→ 直跑；
2. ``context.documents`` 里的架构/设计文档（content 为 JSON 解析）→ **不可信来源**，
   由调用方拒绝静默执行（走人工确认/显式失败，防「上游文档→任意 shell」注入）；
3. 环境变量 ``DLC_BUILD_COMMAND``（运维显式配置，可信）→ 直跑。

无 buildCommand → 返回 None，调用方**跳过构建（不阻断）**。

实现约束（含 S 防护批次2 · A4）：
- 构建用 **subprocess 调 shell 命令**（标准库），在产物所在目录执行；
- **A4**：子进程环境用 :func:`git_workspace.sanitized_env`（剥敏感键）；命令/输出
  统一脱敏（长 base64/hex 视为密钥样数据 → 打码）+ 体积上限，防 stdout→日志旁路外泄；
- 构建失败抛 :class:`BuildError`；超时/命令缺失统一折叠为 :class:`BuildError`。
"""

from __future__ import annotations

import logging
import os
import re
import subprocess
from pathlib import Path

from ._contracts import ArchitectureSchema, StageContext
from .git_workspace import parse_arch_document, sanitized_env

logger = logging.getLogger(__name__)

_BUILD_CMD_ENV = "DLC_BUILD_COMMAND"

# 构建命令超时（秒）：构建可能比 git 命令久（编译/打包），放宽到 10 分钟。
_BUILD_TIMEOUT_S = 600

# A4：命令/输出脱敏与体积上限（防 base64 密钥经 stdout→日志旁路入库）。
_BUILD_OUTPUT_MAX = 200_000
_LONG_B64_RE = re.compile(r"[A-Za-z0-9+/=]{40,}")
_LONG_HEX_RE = re.compile(r"[0-9a-fA-F]{40,}")

# buildCommand 来源标记（resolve_build_command_sourced）。
BUILD_SOURCE_ARCH = "archSchema"
BUILD_SOURCE_DOC = "document"
BUILD_SOURCE_ENV = "env"


class BuildError(Exception):
    """构建命令失败（非 0 退出/超时/命令缺失 → 折叠为契约 FAILED，不穿透路由）。"""


def _redact(text: str | None, limit: int = 2000) -> str:
    """A4：脱敏长 base64/hex（疑似密钥/外泄数据）并截断到 limit。"""
    t = (text or "").strip()
    t = _LONG_B64_RE.sub("<REDACTED>", t)
    t = _LONG_HEX_RE.sub("<REDACTED>", t)
    return t[-limit:] if limit > 0 else t


def resolve_build_command_sourced(
    context: StageContext,
) -> tuple[str | None, str | None]:
    """返回 ``(buildCommand, source)``，source ∈ {archSchema, document, env}。

    未配置 → ``(None, None)``。调用方据此分流：``document`` 来源属不可信（上游文档
    注入面），应拒绝静默执行；``archSchema`` / ``env`` 来源可信，直跑。
    """
    arch = getattr(context, "archSchema", None)
    if arch is not None and getattr(arch, "buildCommand", None):
        return arch.buildCommand, BUILD_SOURCE_ARCH
    for doc in context.documents or []:
        parsed = parse_arch_document(doc)
        if parsed is not None and parsed.buildCommand:
            return parsed.buildCommand, BUILD_SOURCE_DOC
    env = os.environ.get(_BUILD_CMD_ENV)
    return (env, BUILD_SOURCE_ENV) if env else (None, None)


def resolve_build_command(context: StageContext) -> str | None:
    """向后兼容：仅返回 buildCommand 字符串（不区分来源）。"""
    command, _ = resolve_build_command_sourced(context)
    return command


def run_build(command: str, cwd: Path) -> None:
    """在产物所在目录执行构建命令（``subprocess`` 调 shell，标准库）。

    - A4：子进程环境剥敏感键（sanitized_env）；命令/输出脱敏 + 体积上限；
    - 非 0 退出/超时/命令缺失抛 :class:`BuildError`（reason 脱敏后 stderr 摘要）；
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
            env=sanitized_env(),
        )
    except subprocess.TimeoutExpired as exc:
        raise BuildError(f"构建超时（>{_BUILD_TIMEOUT_S}s）：{_redact(command, 200)}") from exc
    except OSError as exc:
        raise BuildError(f"构建命令执行失败（shell 可用？）：{exc}") from exc
    if proc.returncode != 0:
        detail = _redact((proc.stderr or proc.stdout or "")[-_BUILD_OUTPUT_MAX:])
        raise BuildError(f"构建失败 rc={proc.returncode}: {detail}")
    logger.info("CI 构建成功（rc=0）：%s", _redact(command, 200))
