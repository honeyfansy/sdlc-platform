"""git_workspace —— OpenHandsExecutor 的 git 集成（缺口⑧）。

流程：**clone → checkout branch → commit**（AI 写代码前 clone 架构文档里定义的仓库，
AI 写完产物后真实 commit 到该分支）。

repo/branch 来源（MVP 分层，代码见 :func:`resolve_repo_branch`）：
1. 优先解析 ``StageContext.documents`` 中的架构/设计文档 —— 文档 content 为 JSON 时
   用 ``ArchitectureSchema.model_validate_json`` 解析出 ``repo`` / ``branch``；
2. 回退环境变量 ``DLC_GIT_REPO`` / ``DLC_GIT_BRANCH``。

**完整架构 schema 结构化接线（StageContext 直接暴露 ArchitectureSchema 字段）留阶段 2b**，
MVP 只支持 env + documents 解析两种来源。

实现约束：
- git 操作用 **subprocess 调系统 git**（Python 标准库，不引第三方 git 库）；
- 沙箱只读（readOnly）兼容：readOnly 模式**不 clone、不 commit**（工作区只读，产物
  走沙箱目录），由调用方（openhands_executor）在读分支前过滤，本模块不感知 readOnly；
- clone 失败抛 :class:`GitError`（阻断阶段：配置了 repo 却 clone 不了，工作区不可用）；
  commit 失败**只记日志不抛**（旁路，不阻断产物收集，见 :func:`commit_workspace`）；
- commit message 可定制（缺口⑮ doc 阶段归档提交传 ``docs(archive): 阶段文档归档``，
  缺省 ``feat({stageId}): AI 产物``，见 :func:`commit_workspace`）。
"""

from __future__ import annotations

import logging
import os
import subprocess
from pathlib import Path

from ._contracts import ArchitectureSchema, StageContext

logger = logging.getLogger(__name__)

_GIT_REPO_ENV = "DLC_GIT_REPO"
_GIT_BRANCH_ENV = "DLC_GIT_BRANCH"

# 架构/设计文档识别（MVP）：stageId 命中，或标题含架构/architecture/design 关键词。
_ARCH_DOC_STAGE_IDS = {"arch", "architecture"}
_ARCH_TITLE_KEYWORDS = ("架构", "architecture", "design")

# git 命令超时（秒）：clone 大仓库放宽，其余命令 60s 足够。
_CLONE_TIMEOUT_S = 300
_CMD_TIMEOUT_S = 60

# commit 本地 user 配置兜底：git clone 不携带 user.name/user.email，缺失时 commit 会
# 报 "Please tell me who you are"。只在**本次克隆的工作区**写本地配置，不碰全局配置。
_COMMIT_USER_NAME = "DLC AI Agent"
_COMMIT_USER_EMAIL = "dlc-agent@local"


class GitError(Exception):
    """git 命令失败（clone 阶段可抛 → 折叠为契约 FAILED；commit 阶段不抛）。"""


def _run_git(
    args: list[str], cwd: Path | None = None, check: bool = True, timeout: int = _CMD_TIMEOUT_S
) -> subprocess.CompletedProcess:
    """执行系统 git（``git -C cwd args``）。check=True 时非 0 退出抛 GitError。

    超时（TimeoutExpired）/ git 缺失（OSError）也统一折叠为 :class:`GitError`，
    保证 clone 阶段的失败语义单一（调用方只 catch GitError 即可）。
    """
    cmd = ["git", "-C", str(cwd), *args] if cwd is not None else ["git", *args]
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired as exc:
        raise GitError(f"git {' '.join(args)} 超时（>{timeout}s）") from exc
    except OSError as exc:
        raise GitError(f"git 命令执行失败（git 是否安装？）：{exc}") from exc
    if check and proc.returncode != 0:
        detail = (proc.stderr or proc.stdout).strip()[-300:]
        raise GitError(f"git {' '.join(args)} 失败 rc={proc.returncode}: {detail}")
    return proc


# ----------------------------------------------------------------------
# repo/branch 来源（MVP 分层）
# ----------------------------------------------------------------------


def parse_arch_document(doc) -> ArchitectureSchema | None:
    """把单个文档解析为 ArchitectureSchema（repo/branch/buildCommand 的**统一来源**）。

    只尝试**可能是架构/设计文档**的（stageId 为 arch，或标题含架构/architecture/design），
    content 须为 JSON 且能通过 ``ArchitectureSchema`` 校验（含必填 projectId/repo/branch）。
    解析失败返回 None（不抛，静默跳过该文档）。

    git_workspace（缺口⑧，repo/branch）与 ci_build（缺口⑯，buildCommand）共用本函数，
    保证架构 schema 的文档解析方式单一（同一识别规则 + 同一校验）。
    """
    title = (doc.title or "").lower()
    if doc.stageId not in _ARCH_DOC_STAGE_IDS and not any(
        kw in title for kw in _ARCH_TITLE_KEYWORDS
    ):
        return None
    content = (doc.content or "").strip()
    if not content.startswith("{"):
        return None  # 非 JSON 正文（markdown 等），跳过
    try:
        return ArchitectureSchema.model_validate_json(content)
    except ValueError:  # 非 JSON 或不符合 ArchitectureSchema（含必填 projectId/repo/branch）
        return None


def _parse_arch_document(doc) -> tuple[str | None, str | None]:
    """从单个文档尝试解析 ArchitectureSchema 的 repo/branch（见 :func:`parse_arch_document`）。"""
    arch = parse_arch_document(doc)
    if arch is None:
        return None, None
    return (arch.repo or None), (arch.branch or None)


def resolve_repo_branch(context: StageContext) -> tuple[str | None, str | None]:
    """repo/branch 来源（#6 架构 schema 直通，分层）：

    1. **优先**：``context.archSchema``（StageContext 直接暴露 ArchitectureSchema 的 repo/branch）；
    2. **回退**：遍历 ``context.documents`` 找架构/设计文档（content 为 JSON 时解析）；
    3. **回退**：环境变量 ``DLC_GIT_REPO`` / ``DLC_GIT_BRANCH``。

    返回 (None, None) 表示未配置 git → 不 clone 不 commit。
    """
    arch = getattr(context, "archSchema", None)
    if arch is not None and getattr(arch, "repo", None) and getattr(arch, "branch", None):
        return arch.repo, arch.branch
    for doc in context.documents or []:
        repo, branch = _parse_arch_document(doc)
        if repo or branch:
            return repo, branch
    return os.environ.get(_GIT_REPO_ENV), os.environ.get(_GIT_BRANCH_ENV)


# ----------------------------------------------------------------------
# clone → checkout branch（写代码前）
# ----------------------------------------------------------------------


def clone_workspace(repo: str, branch: str | None, dest: Path) -> None:
    """AI 写代码前：``git clone`` 到 workspace 目录，分支非默认分支时 ``checkout -b``。

    - 幂等：dest 已存在 ``.git``（上次 clone 过/续跑）→ 跳过 clone，只保证分支；
    - dest 非空且无 ``.git`` → 不覆盖不删除，记警告跳过 clone（保守，避免毁数据）；
    - 任何 clone/checkout 命令失败抛 :class:`GitError`（阻断阶段，配置了 repo 却
      clone 不了说明工作区不可用，FAILED 比静默跑空更诚实）。
    """
    git_dir = dest / ".git"
    if git_dir.exists():
        logger.info("workspace %s 已 clone（.git 存在），跳过 clone", dest)
    else:
        if dest.exists() and any(dest.iterdir()):
            logger.warning(
                "workspace %s 非空且无 .git，跳过 clone（不覆盖既有文件）", dest
            )
        else:
            dest.parent.mkdir(parents=True, exist_ok=True)
            _run_git(["clone", repo, str(dest)], timeout=_CLONE_TIMEOUT_S)
            logger.info("git clone %s → %s", repo, dest)

    if branch:
        current = _run_git(["rev-parse", "--abbrev-ref", "HEAD"], cwd=dest).stdout.strip()
        if current != branch:
            _run_git(["checkout", "-b", branch], cwd=dest)
            logger.info("git checkout -b %s（默认分支 %s）", branch, current)
        else:
            logger.info("分支 %s 即默认分支，跳过 checkout", branch)


# ----------------------------------------------------------------------
# commit（写完产物后，旁路不阻断）
# ----------------------------------------------------------------------


def commit_workspace(
    workspace_dir: Path, stage_id: str, message: str | None = None
) -> bool:
    """AI 写完产物后：``git add -A && git commit``。

    commit message 缺省 ``feat({stageId}): AI 产物``；缺口⑮ doc 阶段（整理归档，
    非编写新文档）由调用方传 ``docs(archive): 阶段文档归档``，归档文件随 doc 阶段
    提交（复用同一 add -A / commit 逻辑，只是 message 不同）。

    - 不是 git 仓库 → 记警告返回 False（未 clone 或 .git 被删）；
    - 本地 user 配置兜底（克隆不携带 user.name/email，只在本次工作区写本地配置）；
    - **失败只记日志返回 False，不抛异常**（旁路：git 提交是附加动作，不阻断产物收集）；
    - 无变更（nothing to commit）按正常跳过记 info，同样返回 False。
    """
    if not (workspace_dir / ".git").exists():
        logger.warning("跳过 git commit：%s 不是 git 仓库（未 clone）", workspace_dir)
        return False
    msg = message or f"feat({stage_id}): AI 产物"
    try:
        # 本地 user 配置兜底（git clone 不携带 user.name/email；不写全局配置）
        for key, value in (
            ("user.name", _COMMIT_USER_NAME),
            ("user.email", _COMMIT_USER_EMAIL),
        ):
            proc = _run_git(["config", "--get", key], cwd=workspace_dir, check=False)
            if proc.returncode != 0:
                _run_git(["config", key, value], cwd=workspace_dir)

        _run_git(["add", "-A"], cwd=workspace_dir)
        proc = _run_git(
            ["commit", "-m", msg],
            cwd=workspace_dir,
            check=False,
        )
        if proc.returncode != 0:
            if "nothing to commit" in (proc.stderr or ""):
                logger.info("git commit 跳过：无变更（stage=%s）", stage_id)
            else:
                logger.warning(
                    "git commit 失败（旁路，不阻断产物收集）：%s",
                    (proc.stderr or proc.stdout).strip()[-300:],
                )
            return False
        logger.info("git commit 完成 stage=%s：%s", stage_id, proc.stdout.strip()[:120])
        return True
    except (GitError, OSError, subprocess.SubprocessError) as exc:
        logger.warning("git commit 异常（旁路，不阻断产物收集）：%s", exc)
        return False
