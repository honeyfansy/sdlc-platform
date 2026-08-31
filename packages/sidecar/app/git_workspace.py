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

**D1 SSH 凭据管理（按团队 + 指纹 + 本地资源隔离）**：clone 支持按团队注入 SSH key
（``{DLC_SSH_KEY_DIR}/{teamId}/id_rsa``，teamId 优先 ``context.teamId`` 回退环境变量
``DLC_TEAM_ID``），clone 时注入
``GIT_SSH_COMMAND="ssh -i {key} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"``；
指纹用 ``DLC_SSH_KNOWN_HOSTS``（既有 known_hosts 文件路径，或 host[:port] 说明——
后者 clone 时 ssh-keyscan 生成 **per-task** 指纹文件）。**按团队 SSH key + 指纹 +
本地资源隔离，防单用户 qps 与任务互改**（见 :func:`resolve_ssh_auth`）。

**D2 commit 作者绑定负责人**：``commit_workspace`` 支持 author（name + email）参数，
**commit 作者 = 架构/设计阶段负责人，邮箱 username@pkfare.com（钉钉打通后流转进
schema author 字段）**，缺省回退现有兜底（见 :func:`resolve_commit_author`）。
"""

from __future__ import annotations

import logging
import os
import shlex
import subprocess
from pathlib import Path

from ._contracts import ArchitectureSchema, StageContext

logger = logging.getLogger(__name__)

_GIT_REPO_ENV = "DLC_GIT_REPO"
_GIT_BRANCH_ENV = "DLC_GIT_BRANCH"

# D1 SSH 凭据管理（按团队 + 指纹 + 本地资源隔离）：
# - key 按 teamId 隔离：{DLC_SSH_KEY_DIR}/{teamId}/id_rsa（teamId 优先 context.teamId，
#   回退 DLC_TEAM_ID）——同一团队共享一把 key，不把所有任务压在单用户凭据上（防单用户 qps）；
# - 指纹：DLC_SSH_KNOWN_HOSTS 为既有 known_hosts 文件路径，或 host[:port] 说明
#   （后者 clone 时 ssh-keyscan 生成 per-task 指纹文件）；
# - 本地资源隔离：known_hosts 等本地资源按任务（workspace）独立路径，不共享（防任务互改）。
_SSH_KEY_DIR_ENV = "DLC_SSH_KEY_DIR"
_SSH_TEAM_ID_ENV = "DLC_TEAM_ID"
_SSH_KNOWN_HOSTS_ENV = "DLC_SSH_KNOWN_HOSTS"
_SSH_KEY_REL = "id_rsa"

# D2 commit 作者绑定负责人：commit 作者 = 架构/设计阶段负责人，邮箱 {name}@pkfare.com
# （钉钉打通后流转进 schema author 字段，MVP 从 context.author（若 schema 有）或环境读取）。
_COMMIT_AUTHOR_ENV = "DLC_COMMIT_AUTHOR_NAME"
_COMMIT_AUTHOR_EMAIL_DOMAIN = "pkfare.com"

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
    args: list[str],
    cwd: Path | None = None,
    check: bool = True,
    timeout: int = _CMD_TIMEOUT_S,
    env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess:
    """执行系统 git（``git -C cwd args``）。check=True 时非 0 退出抛 GitError。

    ``env`` 为**追加**到当前环境的子进程环境（如 D1 的 ``GIT_SSH_COMMAND``，只注入
    本次子进程，不写全局配置）；超时（TimeoutExpired）/ git 缺失（OSError）也统一
    折叠为 :class:`GitError`，保证 clone 阶段的失败语义单一（调用方只 catch GitError 即可）。
    """
    cmd = ["git", "-C", str(cwd), *args] if cwd is not None else ["git", *args]
    full_env = {**os.environ, **(env or {})} if env else None
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=full_env,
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
# D1 SSH 凭据管理（按团队 + 指纹 + 本地资源隔离）
# ----------------------------------------------------------------------


def resolve_ssh_auth(context) -> tuple[Path | None, str | None]:
    """按团队 SSH key + 指纹 + 本地资源隔离解析 SSH 认证（D1）。

    **防单用户 qps 与任务互改**：
    - **按团队 key**：key 路径 = ``{DLC_SSH_KEY_DIR}/{teamId}/id_rsa``（teamId 优先
      ``context.teamId``，回退环境变量 ``DLC_TEAM_ID``）——同一团队共享一把 key，
      不把所有任务压在单用户凭据上（防单用户 qps 限流）；
    - **指纹**：``DLC_SSH_KNOWN_HOSTS`` 为既有 known_hosts 文件路径，或 host[:port]
      说明（clone 时 ssh-keyscan 生成 per-task 指纹文件）；未配置 → clone 用
      ``StrictHostKeyChecking=accept-new`` 兜底；
    - **本地资源隔离**：key 按 teamId 目录隔离；指纹等本地资源按任务（workspace）
      独立路径，不共享（防任务互改）。

    返回 ``(key_path, known_hosts_source)``；未配置 key 目录/teamId → ``(None, None)``
    （不注入 GIT_SSH_COMMAND，clone 保持原行为）。
    """
    key_dir = os.environ.get(_SSH_KEY_DIR_ENV)
    team_id = getattr(context, "teamId", None) or os.environ.get(_SSH_TEAM_ID_ENV)
    if not key_dir or not team_id:
        return None, None
    key_path = Path(key_dir).expanduser() / str(team_id) / _SSH_KEY_REL
    known_hosts = os.environ.get(_SSH_KNOWN_HOSTS_ENV)
    return key_path, known_hosts


def _ssh_host_spec(repo: str) -> str | None:
    """从 SSH 形态仓库 URL 提取 ``host[:port]``（供 ssh-keyscan 指纹；非 SSH URL → None）。"""
    if repo.startswith("ssh://"):
        host_port = repo[len("ssh://"):].split("/", 1)[0]
    elif (
        "@" in repo
        and ":" in repo
        and not repo.startswith(("http://", "https://", "file://", "/", "."))
    ):
        # git@host:org/repo.git 形态（scp-like）
        host_port = repo.split(":", 1)[0]
    else:
        return None
    host_port = host_port.rsplit("@", 1)[-1]
    return host_port or None


def _ssh_keyscan(host_port: str) -> str:
    """ssh-keyscan 获取 ``host[:port]`` 的指纹（D1 指纹设置；失败抛 GitError）。"""
    host, _, port = host_port.strip().partition(":")
    cmd = ["ssh-keyscan", "-t", "rsa,ed25519"]
    if port:
        cmd += ["-p", port]
    cmd.append(host or host_port)
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=_CMD_TIMEOUT_S)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise GitError(f"ssh-keyscan {host_port} 失败（指纹获取）：{exc}") from exc
    if proc.returncode != 0 or not proc.stdout.strip():
        raise GitError(f"ssh-keyscan {host_port} 失败（指纹获取）：{proc.stderr.strip()[-300:]}")
    return proc.stdout


def _known_hosts_file(dest: Path, source: str) -> Path:
    """known_hosts 指纹文件（D1）：``source`` 为既有文件路径 → 直接复用（操作者预置
    指纹）；否则视为 ``host[:port]`` → ssh-keyscan 生成 **per-task** 文件
    ``{dest.parent}/.dlc-ssh/{dest.name}-known_hosts``——**本地资源隔离：每任务独立
    路径，不共享**（防任务互改）。
    """
    src = Path(source).expanduser()
    if src.is_file():
        return src
    per_task = dest.parent / ".dlc-ssh" / f"{dest.name}-known_hosts"
    per_task.parent.mkdir(parents=True, exist_ok=True)
    per_task.write_text(_ssh_keyscan(source), encoding="utf-8")
    return per_task


def _git_ssh_env(dest: Path, key: Path, known_hosts_source: str | None) -> dict[str, str]:
    """组装 ``GIT_SSH_COMMAND`` 环境（D1，**只注入本次 clone 子进程**）。

    - ``ssh -i {key} -o IdentitiesOnly=yes``：只用按团队解析的这把 key，不尝试
      ssh-agent/默认 key（防任务互改/串 key）；
    - ``-o StrictHostKeyChecking=accept-new``：未 pin 指纹时的兜底；
    - 指纹（known_hosts_source 非空）：追加 ``-o UserKnownHostsFile=...``（既有文件
      或 ssh-keyscan 生成的 per-task 文件）；
    - **本地资源隔离**：不写全局 ``~/.ssh/config``，GIT_SSH_COMMAND 仅注入本次子进程。
    """
    opts = [
        "ssh",
        "-i", str(key),
        "-o", "IdentitiesOnly=yes",
        "-o", "StrictHostKeyChecking=accept-new",
    ]
    if known_hosts_source:
        opts += ["-o", f"UserKnownHostsFile={_known_hosts_file(dest, known_hosts_source)}"]
    return {"GIT_SSH_COMMAND": " ".join(shlex.quote(o) for o in opts)}


# ----------------------------------------------------------------------
# clone → checkout branch（写代码前）
# ----------------------------------------------------------------------


def clone_workspace(
    repo: str,
    branch: str | None,
    dest: Path,
    ssh_key: Path | None = None,
    ssh_known_hosts: str | None = None,
) -> None:
    """AI 写代码前：``git clone`` 到 workspace 目录，分支非默认分支时 ``checkout -b``。

    - 幂等：dest 已存在 ``.git``（上次 clone 过/续跑）→ 跳过 clone，只保证分支；
    - dest 非空且无 ``.git`` → 不覆盖不删除，记警告跳过 clone（保守，避免毁数据）；
    - 任何 clone/checkout 命令失败抛 :class:`GitError`（阻断阶段，配置了 repo 却
      clone 不了说明工作区不可用，FAILED 比静默跑空更诚实）。

    **D1 SSH 凭据**：``ssh_key`` 非空时 clone 注入 ``GIT_SSH_COMMAND``（按团队 key +
    指纹 + 本地资源隔离，见 :func:`_git_ssh_env` / :func:`resolve_ssh_auth`）；key
    文件不存在 → 抛 GitError（凭据配置了却不可用，诚实失败）；``ssh_known_hosts``
    缺省且仓库是 SSH 形态 URL 时，自动 ssh-keyscan 该 host 生成 per-task 指纹文件
    （指纹默认锁定，防中间人/任务互改）。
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
            env = None
            if ssh_key is not None:
                if not ssh_key.exists():
                    raise GitError(f"SSH key 不存在（D1 凭据配置了却不可用）：{ssh_key}")
                kh_source = ssh_known_hosts or _ssh_host_spec(repo)
                env = _git_ssh_env(dest, ssh_key, kh_source)
            _run_git(["clone", repo, str(dest)], timeout=_CLONE_TIMEOUT_S, env=env)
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


def resolve_commit_author(context) -> tuple[str, str] | None:
    """commit 作者 = 架构/设计阶段负责人（D2），邮箱 ``{name}@pkfare.com``。

    MVP 来源分层（**钉钉打通后负责人流转进 schema author 字段**）：
    1. ``context.author``（若 schema 有该字段）；
    2. 环境变量 ``DLC_COMMIT_AUTHOR_NAME``；
    3. 均未配置 → None（commit_workspace 回退现有兜底 ``DLC AI Agent <dlc-agent@local>``）。
    """
    name = getattr(context, "author", None) or os.environ.get(_COMMIT_AUTHOR_ENV) or ""
    name = str(name).strip()
    if not name:
        return None
    return (name, f"{name}@{_COMMIT_AUTHOR_EMAIL_DOMAIN}")


def commit_workspace(
    workspace_dir: Path,
    stage_id: str,
    message: str | None = None,
    author: tuple[str, str] | None = None,
) -> bool:
    """AI 写完产物后：``git add -A && git commit``。

    commit message 缺省 ``feat({stageId}): AI 产物``；缺口⑮ doc 阶段（整理归档，
    非编写新文档）由调用方传 ``docs(archive): 阶段文档归档``，归档文件随 doc 阶段
    提交（复用同一 add -A / commit 逻辑，只是 message 不同）。

    **commit 作者 = 架构/设计阶段负责人，邮箱 username@pkfare.com（钉钉打通后流转
    进 schema author 字段）**（D2）：``author=(name, email)`` 时本地 user.name/email
    直接写为该负责人（无条件覆盖，防续跑时上次任务遗留的本地配置把提交记到别人头上）；
    缺省 None 时回退现有兜底（``DLC AI Agent <dlc-agent@local>``）。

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
        if author is not None and all(str(v).strip() for v in author):
            # D2：commit 作者 = 架构/设计阶段负责人（邮箱 username@pkfare.com）。
            # 无条件写本地配置：防续跑时上次任务遗留的本地 user 配置（任务互改）。
            name, email = (str(v).strip() for v in author)
            _run_git(["config", "user.name", name], cwd=workspace_dir)
            _run_git(["config", "user.email", email], cwd=workspace_dir)
        else:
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
