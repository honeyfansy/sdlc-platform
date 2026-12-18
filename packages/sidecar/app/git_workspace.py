"""git_workspace —— OpenHandsExecutor 的 git 集成（缺口⑧）。

流程：**clone → checkout branch → commit**（AI 写代码前 clone 架构文档里定义的仓库，
AI 写完产物后真实 commit 到该分支）。

repo/branch 来源（MVP 分层，代码见 :func:`resolve_repo_branch`）：
1. 优先解析 ``StageContext.documents`` 中的架构/设计文档 —— 文档 content 为 JSON 时
   用 ``ArchitectureSchema.model_validate_json`` 解析出 ``repo`` / ``branch``；
2. 回退环境变量 ``DLC_GIT_REPO`` / ``DLC_GIT_BRANCH``。

**完整架构 schema 结构化接线（StageContext 直接暴露 ArchitectureSchema 字段）留阶段 2b**，
MVP 只支持 env + documents 解析两种来源。

**ADR-002（行动 9/13）按「仓」维度参数化**：git 侧车同时支持**被测产品仓**（缺省 scope
= product：develop 写被测代码 / test 执行，逻辑不变）与**独立测试仓**（scope = test：
test-case 判定 automation 时测试代码 push 到独立测试仓）。repo/凭据/分支前缀各支持
第二组 env（``DLC_TEST_GIT_REPO`` / ``DLC_TEST_GIT_BRANCH``、``DLC_TEST_SSH_KEY_DIR``、
``DLC_TEST_GIT_PUSH_PREFIX``），**env 优先、缺省回退产品仓**——缺省部署零配置，develop
行为不变。详见 :func:`resolve_repo_branch` / :func:`resolve_ssh_auth` /
:func:`code_push_prefix`。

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
import re
import shlex
import subprocess
import tempfile
from pathlib import Path

from ._contracts import ArchitectureSchema, StageContext

logger = logging.getLogger(__name__)

_GIT_REPO_ENV = "DLC_GIT_REPO"
_GIT_BRANCH_ENV = "DLC_GIT_BRANCH"

# ADR-002（行动 9/13）独立测试仓（scope="test"）第二组配置：test-case 判定 automation 时
# 测试代码 push 到独立测试仓（与被测产品仓分离，见 ADR-002 D4「独立测试仓 + 按需建仓」）。
# env 优先、缺省回退产品仓解析（:func:`resolve_repo_branch` scope="test"）。
_TEST_GIT_REPO_ENV = "DLC_TEST_GIT_REPO"
_TEST_GIT_BRANCH_ENV = "DLC_TEST_GIT_BRANCH"

# repo/凭据/分支前缀解析的「仓」维度（ADR-002 行动 9/13）：
# - GIT_SCOPE_PRODUCT="product"：被测产品仓（缺省，develop/test 等，行为不变）；
# - GIT_SCOPE_TEST="test"：独立测试仓（test-case 产码 automation 时启用）。
GIT_SCOPE_PRODUCT = "product"
GIT_SCOPE_TEST = "test"

# D1 SSH 凭据管理（按团队 + 指纹 + 本地资源隔离）：
# - key 按 teamId 隔离：{key_dir}/{teamId}/id_rsa（teamId 优先 context.teamId，
#   回退 DLC_TEAM_ID）——同一团队共享一把 key，不把所有任务压在单用户凭据上（防单用户 qps）；
# - key_dir 按仓维度（ADR-002 行动 9）：product 读 DLC_SSH_KEY_DIR；test（独立测试仓）
#   读 DLC_TEST_SSH_KEY_DIR（**第二组密钥**，与产品仓凭据隔离——ADR-002 负面对价），
#   未配置回退 DLC_SSH_KEY_DIR（两仓共用 robot key 的部署零配置）；
# - 指纹：DLC_SSH_KNOWN_HOSTS 为既有 known_hosts 文件路径，或 host[:port] 说明
#   （后者 clone 时 ssh-keyscan 生成 per-task 指纹文件）；
# - 本地资源隔离：known_hosts 等本地资源按任务（workspace）独立路径，不共享（防任务互改）。
_SSH_KEY_DIR_ENV = "DLC_SSH_KEY_DIR"
_SSH_TEST_KEY_DIR_ENV = "DLC_TEST_SSH_KEY_DIR"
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

# git 命令超时（秒）：clone/push 大仓库放宽，其余命令 60s 足够。
_CLONE_TIMEOUT_S = 300
_PUSH_TIMEOUT_S = 300
_CMD_TIMEOUT_S = 60

# git 产物模式（develop/test-case）：robot 推送的独立子分支（前缀 dlc/，gitlab 分支分组约定）。
# 分支名 = {prefix}{projectId}-{stageId}：同一 (project, stage) 的 retry 复用
# 同一 conversation/工作树 → 同一子分支累积提交、快进 push；不同 project/repo 天然隔离。
# 前缀可配置（缺省 "dlc/"）：product 仓 DLC_GIT_PUSH_PREFIX；独立测试仓
# DLC_TEST_GIT_PUSH_PREFIX（未配置回退 product），见 :func:`code_push_prefix`。
_CODE_PUSH_PREFIX = "dlc/"
_GIT_PUSH_PREFIX_ENV = "DLC_GIT_PUSH_PREFIX"
_TEST_GIT_PUSH_PREFIX_ENV = "DLC_TEST_GIT_PUSH_PREFIX"

# ADR-002（行动 9/13）git 产物模式产码阶段集合：git 产物（GitLab 分支引用）不再锁死在
# develop——集合成员阶段均可（默认 ("develop",)，行为不变；test-case 需显式加入
# DLC_GIT_REF_STAGES 才可经意图开启）。test-case 是否真产码另由「测试代码意图」两拍闸
# 判定（:func:`resolve_test_code_intent`，缺省 none = 不产码，存量零破坏）。
_GIT_REF_STAGES_ENV = "DLC_GIT_REF_STAGES"
_DEFAULT_GIT_REF_STAGES = ("develop",)
# test-code 意图（ADR-002 D1 两拍第一拍结果落地到侧车进程）：StageContext 若携带
# testCodeIntent（后续 schema 扩展）优先读取；当前契约无该字段，由编排层经
# DLC_TEST_CODE_INTENT（automation/none）注入（test-case 产码闸）。
_TEST_CODE_INTENT_ENV = "DLC_TEST_CODE_INTENT"
_INTENT_AUTOMATION = "automation"
_INTENT_NONE = "none"

# ----------------------------------------------------------------------
# 防护（S 防护批次1）：A1 关 hooks / A3 env 黑名单 / A2 URL·origin·ref 护栏
# ----------------------------------------------------------------------
# A1：agent 可写 workspace 内 `.git/hooks`（置 +x 后 sidecar 自己 commit/push 触发=持钥
# 任意代码）；_run_git 统一注入 `-c core.hooksPath=<空目录>`（命令行 -c 优先级高于
# agent 改写的 config）。空目录按进程隔离建在 /tmp，不落 workspace。
# A3：_run_git 子进程环境按「敏感前缀/精确名」黑名单剥离（防 DLC_*_API_KEY/DSN 进
# ps eww / 子进程可见域），再叠加调用方注入的 GIT_SSH_COMMAND。
# A2：repo URL 校验（禁内嵌凭据；可选 DLC_GIT_ALLOWED_HOSTS 白名单）+ push 前 origin
# 对账 + push 分支名/当前分支护栏。
_SENSITIVE_ENV_MARKERS = (
    "TOKEN", "SECRET", "PASSWORD", "PASSWD", "CREDENTIAL", "PRIVATE_KEY",
    "API_KEY", "DSN", "PASSPHRASE",
)
_SENSITIVE_ENV_EXACT = {"DATABASE_URL", "DATABASE_DSN"}
_ALLOWED_HOSTS_ENV = "DLC_GIT_ALLOWED_HOSTS"

_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9._-]+$")
# 分支前缀护栏：须为「安全段 + /」（如 dlc/、qa/robot/）——push 护栏（A2）依赖前缀
# 命名分组拒绝推 tag/受保护（main/dev）/任意分支；前缀本身可经 env 配置
# （DLC_GIT_PUSH_PREFIX / DLC_TEST_GIT_PUSH_PREFIX），非法即抛 GitError。
_SAFE_PREFIX_RE = re.compile(r"^[A-Za-z0-9._-]+/$")


def _push_branch_regex(prefix: str) -> re.Pattern:
    """给定前缀的 push 分支护栏正则（``{prefix}[A-Za-z0-9._-]+``，prefix 先 re.escape）。"""
    return re.compile(rf"^{re.escape(prefix)}[A-Za-z0-9._-]+$")


# ----------------------------------------------------------------------
# ADR-002（行动 9/13）产码阶段集合 / 测试代码意图 / 分支前缀（可配置，缺省兼容）
# ----------------------------------------------------------------------


def configured_git_ref_stages() -> tuple[str, ...]:
    """git 产物模式产码阶段集合：``DLC_GIT_REF_STAGES``（逗号/空白分隔）→ tuple。

    缺省 ``("develop",)``——develop 行为不变；test-case 需显式加入集合才可能开启 git
    产物模式（是否真产码另由测试代码意图闸判定，见 :func:`resolve_test_code_intent`）。
    未配置/解析为空 → 回退缺省（向后兼容）。
    """
    raw = os.environ.get(_GIT_REF_STAGES_ENV, "").strip()
    if not raw:
        return _DEFAULT_GIT_REF_STAGES
    stages = tuple(s.strip().lower() for s in re.split(r"[,，\s]+", raw) if s.strip())
    return stages or _DEFAULT_GIT_REF_STAGES


def is_git_ref_stage(stage_id: str) -> bool:
    """``stage_id`` 是否为已配置的 git 产物模式产码阶段（见 :func:`configured_git_ref_stages`）。"""
    return (stage_id or "").strip().lower() in configured_git_ref_stages()


def resolve_test_code_intent(context) -> str | None:
    """测试代码意图解析（ADR-002 D1 两拍：第一拍 test-strategy 的 testCodeIntent）：
    test-case 阶段是否产码（automation）的**闸信号**。

    1. ``context.testCodeIntent`` 优先——StageContext 后续若扩展携带该字段（编排层透传
       test-strategy stage-result 的意图；兼容枚举/字符串值 automation/none）；
    2. 回退环境变量 ``DLC_TEST_CODE_INTENT``（automation/none）——当前 StageContext 契约
       无此字段（extra=forbid），编排层把第一拍拍板结果经环境注入侧车进程；
    3. 均未配置或值非法 → None（**缺省语义 = none**：test-case 不产码、不接 git，
       走文件产物原路径，存量零破坏）。

    返回 ``"automation"`` / ``"none"`` / ``None``。
    """
    raw = getattr(context, "testCodeIntent", None)
    if raw is not None:
        raw = str(getattr(raw, "value", raw))
    else:
        raw = os.environ.get(_TEST_CODE_INTENT_ENV, "")
    value = (raw or "").strip().lower()
    if value not in (_INTENT_AUTOMATION, _INTENT_NONE):
        return None
    return value


def code_push_prefix(scope: str = GIT_SCOPE_PRODUCT) -> str:
    """robot 推送子分支前缀（可配置，缺省 "dlc/"；A2 护栏：前缀须「安全段 + /」）。

    - ``scope="product"``（缺省，被测产品仓）：``DLC_GIT_PUSH_PREFIX``；
    - ``scope="test"``（独立测试仓）：``DLC_TEST_GIT_PUSH_PREFIX``，未配置回退 product
      （两仓共用同一命名分组的部署零配置）。
    前缀非法（非安全段 + / 形态）抛 GitError（防分支注入/推任意分支）。
    """
    if scope == GIT_SCOPE_TEST:
        raw = (
            os.environ.get(_TEST_GIT_PUSH_PREFIX_ENV, "").strip()
            or os.environ.get(_GIT_PUSH_PREFIX_ENV, "").strip()
        )
    else:
        raw = os.environ.get(_GIT_PUSH_PREFIX_ENV, "").strip()
    prefix = raw or _CODE_PUSH_PREFIX
    if prefix != _CODE_PUSH_PREFIX and not _SAFE_PREFIX_RE.match(prefix):
        raise GitError(
            f"git push 前缀非法（须为安全段 + /，如 dlc/、qa/robot/）：{prefix!r}"
        )
    return prefix


def _is_safe_push_branch(branch: str) -> bool:
    """A2 push 分支护栏：分支须匹配**任一已配置前缀**（product/test 两套命名分组）。

    前缀缺省均回退 "dlc/" → 与既有 ``^dlc/[A-Za-z0-9._-]+$`` 语义一致；自定义前缀
    （DLC_GIT_PUSH_PREFIX / DLC_TEST_GIT_PUSH_PREFIX）后按实际前缀校验——拒绝推 tag/
    受保护分支（main/dev）/任意分支。前缀配置非法时回退默认前缀（由生成侧先抛）。
    """
    try:
        prefixes = {code_push_prefix(GIT_SCOPE_PRODUCT), code_push_prefix(GIT_SCOPE_TEST)}
    except GitError:
        prefixes = {_CODE_PUSH_PREFIX}
    return any(_push_branch_regex(p).match(branch or "") for p in prefixes)


_EMPTY_HOOKS_DIR: Path | None = None


def _empty_hooks_dir() -> str:
    """返回一个**空的** hooks 目录（A1）：git 子进程 `core.hooksPath` 指向它 → 永不执行
    workspace `.git/hooks`。按进程隔离创建一次，惰性初始化。"""
    global _EMPTY_HOOKS_DIR
    if _EMPTY_HOOKS_DIR is None:
        d = Path(tempfile.gettempdir()) / f"dlc-nohooks-{os.getpid()}"
        d.mkdir(parents=True, exist_ok=True)
        _EMPTY_HOOKS_DIR = d
    return str(_EMPTY_HOOKS_DIR)


def sanitized_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    """A3：构造 git/build 子进程环境——复制 os.environ 但剥离敏感键，再叠加 ``extra``。

    黑名单判据：精确名（DATABASE_URL 等）或含敏感标记（TOKEN/SECRET/API_KEY…）。
    ``PATH`` 等常规键不受影响；调用方注入的 ``GIT_SSH_COMMAND`` 经 extra 追加。
    """
    base: dict[str, str] = {}
    for key, value in os.environ.items():
        uk = key.upper()
        if key in _SENSITIVE_ENV_EXACT or uk in _SENSITIVE_ENV_EXACT:
            continue
        if any(marker in uk for marker in _SENSITIVE_ENV_MARKERS):
            continue
        # PAT：单独处理，避免误杀 PATH
        if "PAT" in uk and "PATH" not in uk:
            continue
        base[key] = value
    if extra:
        base.update(extra)
    return base


def _repo_host(repo: str) -> str | None:
    """提取 repo 的 host（含端口）；本地路径（无 host）→ None。"""
    r = (repo or "").strip()
    if r.startswith(("http://", "https://", "ssh://")):
        return r.split("://", 1)[1].split("/", 1)[0].rsplit("@", 1)[-1]
    if "@" in r and ":" in r and not r.startswith(("/", ".")):
        return r.split(":", 1)[0].rsplit("@", 1)[-1]
    return None


def validate_repo_url(repo: str) -> None:
    """A2：校验 repo URL 形态。

    - 拒绝内嵌凭据（``scheme://user:pass@host`` / ``scheme://token@host``）；
    - 配置了 ``DLC_GIT_ALLOWED_HOSTS``（逗号/空白分隔）时：本地路径/未在白名单的 host
      一律拒绝（白名单模式 = 只允许列出的远程 host）。
    未配置白名单时保持向后兼容（本地 bare-remote 测试 / 内网自由 clone）。
    """
    r = (repo or "").strip()
    if not r:
        raise GitError("git repo URL 为空")
    if "://" in r:
        authority = r.split("://", 1)[1].split("/", 1)[0]
        if "@" in authority:
            userinfo = authority.rsplit("@", 1)[0]
            # 允许标准 ``ssh://git@host/…``（用户名 git）；拒绝 token@/user:pass@/oauth2:token@
            if userinfo != "git":
                raise GitError("git repo URL 不得内嵌凭据（token@ / user:pass@）")
    allowed = os.environ.get(_ALLOWED_HOSTS_ENV, "").strip()
    if allowed:
        allowed_hosts = {h for h in re.split(r"[,\s]+", allowed) if h}
        host = _repo_host(r)
        if host is None or host not in allowed_hosts:
            raise GitError(
                f"git repo host 不在白名单：{host!r}（DLC_GIT_ALLOWED_HOSTS={allowed}）"
            )


def _normalize_url(url: str) -> str:
    """归一化 repo URL 供对账（去尾斜杠与 .git 尾缀）。"""
    u = (url or "").strip().rstrip("/")
    if u.endswith(".git"):
        u = u[:-4]
    return u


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
    """执行系统 git（``git -C cwd -c core.hooksPath=… args``）。check=True 时非 0 退出抛 GitError。

    - A1：统一注入 ``-c core.hooksPath=<空目录>``，使 workspace `.git/hooks` 永不执行
      （防 agent 写钩子在 sidecar commit/push 时 RCE）；
    - A3：子进程环境用 :func:`_sanitized_env`（剥敏感键），再叠加 ``env`` 里调用方注入的
      凭据（如 D1 的 ``GIT_SSH_COMMAND``，只注入本次子进程，不写全局配置）；
    - 超时（TimeoutExpired）/ git 缺失（OSError）统一折叠 :class:`GitError`。
    """
    hook_opt = f"core.hooksPath={_empty_hooks_dir()}"
    cmd = (
        ["git", "-C", str(cwd), "-c", hook_opt, *args]
        if cwd is not None
        else ["git", "-c", hook_opt, *args]
    )
    full_env = sanitized_env(env)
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


def resolve_repo_branch(
    context: StageContext,
    scope: str = GIT_SCOPE_PRODUCT,
) -> tuple[str | None, str | None]:
    """repo/branch 来源（ADR-002 行动 9/13 按仓维度参数化；scope 缺省 product 行为不变）：

    ``scope="product"``（**被测产品仓**——develop 写被测代码 / test 执行，逻辑不变）：
        1. **优先**：``context.archSchema``（StageContext 直接暴露 ArchitectureSchema 的
           repo/branch）；
        2. **回退**：遍历 ``context.documents`` 找架构/设计文档（content 为 JSON 时解析）；
        3. **回退**：环境变量 ``DLC_GIT_REPO`` / ``DLC_GIT_BRANCH``。

    ``scope="test"``（**独立测试仓**——test-case 产码（意图 automation）时测试代码落点，
    ADR-002 D4）：
        1. **env 优先**：``DLC_TEST_GIT_REPO`` / ``DLC_TEST_GIT_BRANCH``（按需建仓的
           「测试仓地址来源」配置承载）；
        2. **缺省回退 product 解析**：两仓 env 均未配置时与产品仓解析结果一致
           （零配置部署不破坏；真正独立测试仓由平台配置 DLC_TEST_GIT_* 承载）。

    返回 (None, None) 表示未配置 git → 不 clone 不 commit。
    """
    if scope == GIT_SCOPE_TEST:
        test_repo = os.environ.get(_TEST_GIT_REPO_ENV)
        test_branch = os.environ.get(_TEST_GIT_BRANCH_ENV)
        if test_repo or test_branch:
            return test_repo, test_branch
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


def resolve_ssh_auth(
    context,
    scope: str = GIT_SCOPE_PRODUCT,
) -> tuple[Path | None, str | None]:
    """按团队 SSH key + 指纹 + 本地资源隔离解析 SSH 认证（D1；ADR-002 行动 9 支持第二组凭据）。

    **防单用户 qps 与任务互改**：
    - **按团队 key**：key 路径 = ``{key_dir}/{teamId}/id_rsa``（teamId 优先
      ``context.teamId``，回退环境变量 ``DLC_TEAM_ID``）——同一团队共享一把 key，
      不把所有任务压在单用户凭据上（防单用户 qps 限流）；
    - **key_dir 按仓维度**：``scope="product"``（缺省）读 ``DLC_SSH_KEY_DIR``；
      ``scope="test"``（独立测试仓）读 ``DLC_TEST_SSH_KEY_DIR``（**第二组密钥**——测试仓
      与产品仓凭据隔离，ADR-002 负面对价「不可复用产品仓凭据」），未配置回退
      ``DLC_SSH_KEY_DIR``（两仓共用同一组 robot key 的部署零配置，行为不变）；
    - **指纹**：``DLC_SSH_KNOWN_HOSTS`` 为既有 known_hosts 文件路径，或 host[:port]
      说明（clone 时 ssh-keyscan 生成 per-task 指纹文件）；未配置 → clone 用
      ``StrictHostKeyChecking=accept-new`` 兜底；
    - **本地资源隔离**：key 按 teamId 目录隔离；指纹等本地资源按任务（workspace）
      独立路径，不共享（防任务互改）。

    返回 ``(key_path, known_hosts_source)``；未配置 key 目录/teamId → ``(None, None)``
    （不注入 GIT_SSH_COMMAND，clone 保持原行为）。
    """
    key_dir_env = _SSH_TEST_KEY_DIR_ENV if scope == GIT_SCOPE_TEST else _SSH_KEY_DIR_ENV
    key_dir = os.environ.get(key_dir_env) or os.environ.get(_SSH_KEY_DIR_ENV)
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


def resolve_git_ssh_env(
    dest: Path,
    repo: str | None,
    ssh_key: Path | None,
    ssh_known_hosts: str | None,
) -> dict[str, str] | None:
    """解析 git 子进程的 SSH 环境（D1），供 clone **与后续 fetch/push 复用**。

    - ``ssh_key`` 为 None（未配置按团队 key）→ 返回 None（不注入 GIT_SSH_COMMAND）；
    - key 配置了但文件不存在 → 抛 GitError（凭据配置了却不可用，诚实失败）；
    - known_hosts 缺省且仓库是 SSH 形态 URL 时，自动取该 host（:func:`_ssh_host_spec`），
      clone/后续 push 阶段由 :func:`_known_hosts_file` 生成 per-task 指纹文件。
    """
    if ssh_key is None:
        return None
    if not ssh_key.exists():
        raise GitError(f"SSH key 不存在（D1 凭据配置了却不可用）：{ssh_key}")
    kh_source = ssh_known_hosts or _ssh_host_spec(repo or "")
    return _git_ssh_env(dest, ssh_key, kh_source)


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
    validate_repo_url(repo)  # A2：URL 形态/白名单护栏（禁内嵌凭据、可选 host 白名单）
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
            env = resolve_git_ssh_env(dest, repo, ssh_key, ssh_known_hosts)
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
    """commit 作者 = **当前阶段负责人**（D2/D3），邮箱 ``{username}@pkfare.com``。

    身份模型（用户已拍板）：commit author 按**各阶段已设置的负责人**（stage assignment
    owner），不再写死为架构负责人；推送凭据（robot SSH key）与 author 分离。

    MVP 来源分层（负责人由编排层从 org.stageAssignments 注入，见 stage-context schema）：
    1. ``context.author``（当前阶段负责人 username）+ ``context.authorName``（展示名，
       commit author.name，GitLab 页面按此展示为本人；缺省回落 username）；
    2. 环境变量 ``DLC_COMMIT_AUTHOR_NAME``；
    3. 均未配置 → None（commit_workspace 回退现有兜底 ``DLC AI Agent <dlc-agent@local>``）。

    返回 ``(author.name, author.email)``；email = ``{username}@pkfare.com``
    （username 来自 context.author / env，**不用展示名拼邮箱**，防中文名邮箱）。
    """
    username = str(
        getattr(context, "author", None) or os.environ.get(_COMMIT_AUTHOR_ENV) or ""
    ).strip()
    if not username:
        return None
    display = str(
        getattr(context, "authorName", None) or username
    ).strip() or username
    return (display, f"{username}@{_COMMIT_AUTHOR_EMAIL_DOMAIN}")


def commit_workspace(
    workspace_dir: Path,
    stage_id: str,
    message: str | None = None,
    author: tuple[str, str] | None = None,
    run_id: str | None = None,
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
        # ADR-016 P1b：commit 带 DLC-Run-Id trailer——接管后按 runId 可查「这一 run 已经
        # 提交过没有」（`git log --grep=DLC-Run-Id: <runId>`），不重复制造同一份提交。
        commit_msg = f"{msg}\n\nDLC-Run-Id: {run_id}" if run_id else msg
        proc = _run_git(
            ["commit", "-m", commit_msg],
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


def find_run_commits(workspace_dir: Path, run_id: str) -> list[str]:
    """按 ``DLC-Run-Id`` trailer 查该 run 在本仓库里的提交（ADR-016 P1b 去重）。

    ``git log --grep="DLC-Run-Id: <runId>" --format=%H``：同一个 run 接管重跑时
    先看这一 run 有没有提交过——有就别再制造同一份；没有才提交。
    非 git 仓库 / git 不可用 → 返回空（不抛，旁路语义）。
    """
    if not run_id or not (workspace_dir / ".git").exists():
        return []
    try:
        proc = _run_git(
            ["log", f"--grep=DLC-Run-Id: {run_id}", "--format=%H"],
            cwd=workspace_dir,
            check=False,
        )
    except (GitError, OSError, subprocess.SubprocessError):
        return []
    if proc.returncode != 0:
        return []
    return [line.strip() for line in (proc.stdout or "").splitlines() if line.strip()]


# ----------------------------------------------------------------------
# git 产物模式（develop/test = GitLab 分支引用）：子分支准备 + push + 回查
# ----------------------------------------------------------------------
#
# 语义（S2，真实 GitLab）：
# - robot（通用账号 developer）用团队 SSH key 推送**独立子分支**，不在受保护集成
#   分支（架构文档声明的 branch，通常 main/dev）上直接提交——推子分支、人合 main；
# - commit author = 当前阶段负责人（git author 字段，与推送账号分离，GitLab 按此展示）；
# - push 失败是**硬失败**（抛 GitError → 契约 FAILED code=GIT_PUSH_FAILED retryable），
#   与 doc 归档的旁路 commit 语义严格区分（卡片 sha 必须可信）；
# - 同一 (projectId, stageId) 的 retry 复用同一 conversation/工作树 → 子分支累积提交、
#   快进 push；跨实例/清空工作区后重跑 → 远端已有子分支时 fetch 续接（非快进冲突由
#   retry 上层处理，不强推）。


def code_push_branch(project_id: str, stage_id: str, prefix: str | None = None) -> str:
    """git 产物模式的推送子分支名：``{prefix}{projectId}-{stageId}``。

    ``prefix`` 缺省 = :func:`code_push_prefix`（product）→ "dlc/"（行为不变）；test-case
    产码走独立测试仓时由调用方传 :func:`code_push_prefix`(scope="test")。
    projectId/stageId 仅允许 ``[A-Za-z0-9._-]``（A2 护栏：分支名注入防护），非法即抛
    GitError；不同 project/repo 天然隔离，同一 (project, stage) 重试/打回复用同一子分支。
    """
    for label, value in (("projectId", project_id), ("stageId", stage_id)):
        if not _SAFE_ID_RE.match(value or ""):
            raise GitError(
                f"{label} 含非法字符（仅允许 [A-Za-z0-9._-]）：{value!r}"
            )
    return f"{prefix or code_push_prefix()}{project_id}-{stage_id}"


def head_sha(workspace_dir: Path) -> str:
    """回读当前 HEAD 的完整 commit SHA（小写 hex40）。非 git 仓库抛 GitError。"""
    proc = _run_git(["rev-parse", "HEAD"], cwd=workspace_dir)
    return proc.stdout.strip().lower()


def has_working_changes(workspace_dir: Path) -> bool:
    """工作区是否有未提交变更（git status --porcelain 非空）。非 git 仓库抛 GitError。"""
    proc = _run_git(["status", "--porcelain"], cwd=workspace_dir)
    return bool(proc.stdout.strip())


def remote_has_branch(workspace_dir: Path, branch: str, ssh_env: dict[str, str] | None) -> bool:
    """远端是否已存在该分支（git ls-remote --heads）。网络失败按 False 处理（由 push 再报）。"""
    proc = _run_git(
        ["ls-remote", "--heads", "origin", branch],
        cwd=workspace_dir,
        check=False,
        timeout=_PUSH_TIMEOUT_S,
        env=ssh_env,
    )
    return proc.returncode == 0 and branch in proc.stdout


def ensure_code_branch(
    workspace_dir: Path,
    push_branch: str,
    ssh_env: dict[str, str] | None = None,
) -> None:
    """AI 写码前把工作区切到 git 产物模式的子分支（在集成声明分支 clone 之后调用）。

    - 本地已有该分支 → 直接切（retry 同工作树复用）；
    - 本地没有、远端已有 → fetch 后从 ``origin/{push_branch}`` 建本地分支续接
      （跨实例/清空工作区后重跑同一子分支，不丢历史）；
    - 都没有 → 从当前 HEAD（集成分支基线）新建。
    失败抛 GitError（git 产物模式下分支不可用 = 工作区不可用，诚实失败）。
    """
    local_exists = (
        _run_git(
            ["rev-parse", "--verify", f"refs/heads/{push_branch}"],
            cwd=workspace_dir,
            check=False,
        ).returncode
        == 0
    )
    if local_exists:
        current = _run_git(["rev-parse", "--abbrev-ref", "HEAD"], cwd=workspace_dir).stdout.strip()
        if current != push_branch:
            _run_git(["switch", push_branch], cwd=workspace_dir)
        return
    if remote_has_branch(workspace_dir, push_branch, ssh_env):
        _run_git(
            ["fetch", "origin", f"{push_branch}:refs/remotes/origin/{push_branch}"],
            cwd=workspace_dir,
            timeout=_PUSH_TIMEOUT_S,
            env=ssh_env,
        )
        _run_git(
            ["switch", "-c", push_branch, f"origin/{push_branch}"],
            cwd=workspace_dir,
        )
        return
    _run_git(["switch", "-c", push_branch], cwd=workspace_dir)


def push_workspace(
    workspace_dir: Path,
    push_branch: str,
    ssh_env: dict[str, str] | None = None,
    repo: str | None = None,
) -> str:
    """push 当前子分支到远端并回查：返回远端分支头的 commit SHA（小写 hex40）。

    A2 护栏（push 前全部强制）：
    - 分支名必须匹配已配置前缀（product/test 两套，缺省均 ``dlc/``）+ 安全字符
      （``[A-Za-z0-9._-]+``；拒绝推 tag/受保护/任意分支，见 :func:`_is_safe_push_branch`）；
    - 当前 HEAD 分支必须等于 ``push_branch``（防推错分支/推分支头≠产物）；
    - ``repo`` 非空时校验 URL + 对账 ``remote.origin.url`` == 期望 repo（防 origin 改道）。

    - push 失败抛 GitError（**硬失败**：git 产物模式卡片 sha 必须可信）；
    - push 成功后 ``ls-remote`` 回查远端头 == 本地 HEAD（不一致 → GitError）。

    **ADR-002 D4 按需建仓挂点（scope="test" 独立测试仓；行动 9/12 平台侧）**：push 到达
    本函数时仓库必已存在（clone 成功在先），此处是**幂等复用**语义——远端已有该子分支时
    快进累积、没有时新建该分支（:func:`ensure_code_branch` / 上层 remote_has_branch
    已承接分支级幂等）。「仓不存在需**幂等建仓/复用**」的挂点在 clone 之前/clone 失败折叠处
    （真实 GitLab create-project API 调用由平台侧接入，本次最小承载 = 配置模型
    DLC_TEST_GIT_* + 注释挂点，未引入新依赖）。
    """
    if not _is_safe_push_branch(push_branch):
        try:
            prefixes = (
                f"{code_push_prefix(GIT_SCOPE_PRODUCT)!r}（product）/"
                f"{code_push_prefix(GIT_SCOPE_TEST)!r}（test）"
            )
        except GitError:
            prefixes = f"{_CODE_PUSH_PREFIX!r}"
        raise GitError(
            f"拒绝 push：分支名非法（必须 {prefixes} 前缀 + 安全字符）：{push_branch!r}"
        )
    current = _run_git(["rev-parse", "--abbrev-ref", "HEAD"], cwd=workspace_dir).stdout.strip()
    if current != push_branch:
        raise GitError(f"拒绝 push：当前分支 {current!r} != 期望 {push_branch!r}")
    if repo:
        validate_repo_url(repo)
        origin = _run_git(
            ["config", "--get", "remote.origin.url"], cwd=workspace_dir, check=False
        ).stdout.strip()
        if not origin or _normalize_url(origin) != _normalize_url(repo):
            raise GitError(
                f"拒绝 push：remote.origin.url 被篡改（期望 {repo!r}，实际 {origin!r}）"
            )
    _run_git(
        ["push", "-u", "origin", push_branch],
        cwd=workspace_dir,
        timeout=_PUSH_TIMEOUT_S,
        env=ssh_env,
    )
    sha = head_sha(workspace_dir)
    proc = _run_git(
        ["ls-remote", "origin", f"refs/heads/{push_branch}"],
        cwd=workspace_dir,
        timeout=_PUSH_TIMEOUT_S,
        env=ssh_env,
        check=False,
    )
    if proc.returncode != 0 or sha not in proc.stdout:
        raise GitError(
            f"git push 后回查不一致：本地 HEAD={sha}，远端 refs/heads/{push_branch} "
            f"= {(proc.stdout or proc.stderr).strip()[-200:]}"
        )
    logger.info("git push %s → origin/%s sha=%s", workspace_dir, push_branch, sha)
    return sha
