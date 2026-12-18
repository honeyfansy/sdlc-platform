"""run 级工作目录登记表（ADR-011 D3 / ADR-012 D2）。

背景
----
平台早期把 workspace 目录键定为 ``conversation_id``（由 projectId+stageId+goalRef
确定性推导）。问题是它把「同一阶段的所有次尝试」映射到同一个目录：重试会复用上一次
的残留文件，多副本下同一 conversation 还会互踩。ADR-011 决定改为「每 run 一个一次性
沙箱」，键换成 ``runId``（projectId+stageId+attempt 派生）。

但 workspace 一旦改成 run 级目录，产物读取端点就无法再用 conversation_id 反推路径了
（它只知道 projectId/stageId）。因此这里落一张**索引**：runId → 归属信息，端点按
「runId → 该阶段最新 run → conversation_id（旧数据）」的顺序解析。

目录约定
--------
::

    <workspace_base>/_runs/<runId>.json      # 索引条目（一个 run 一份）
    <workspace_base>/<runId>/                # 该 run 的工作目录

``_runs`` 前缀带下划线，且 runId 为 32 位 hex，不会与 run 目录重名。

本模块只依赖标准库（便于任意解释器直接验证）。
"""

from __future__ import annotations

import json
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

RUNS_DIRNAME = "_runs"


def runs_dir(workspace_base: Path | str) -> Path:
    """索引目录：``<workspace_base>/_runs``。"""
    return Path(workspace_base) / RUNS_DIRNAME


def run_key(context: Any, conversation_id: str) -> str:
    """取本次执行的工作目录键：优先 ``context.runId``，缺失时回落 conversation_id。

    回落是**兼容旧调用链**（编排层尚未下传 runId）；一旦全链路下传即可删掉回落分支。
    """
    rid = getattr(context, "runId", None)
    if isinstance(rid, str) and rid.strip():
        return rid.strip()
    return conversation_id


def register_run(
    workspace_base: Path | str,
    *,
    run_id: str,
    project_id: str,
    stage_id: str,
    conversation_id: str | None = None,
    attempt: int | None = None,
    goal_ref: str | None = None,
    epoch: int | None = None,
    executor: str | None = None,
) -> Path:
    """登记一个 run（幂等覆盖）。返回索引文件路径。

    走「临时文件 + os.replace」原子写：崩溃时不会留下半份 JSON 让端点读崩。
    调用方应把本函数当**旁路**——登记失败不应阻断阶段执行。

    ADR-016 P1b：条目里带 ``epochs[]``——同一 attempt 内每换一代执行体（epoch+1）
    就追加一条，崩溃接管后能看到「第 0 代死在 12:00，第 1 代 12:02 接手」。
    同一 epoch 重复登记（proxy 重试同代）覆盖该条而不是重复追加。
    合并而非重写：不动旧条目里的 ``manifest`` 等其它字段。
    """
    d = runs_dir(workspace_base)
    d.mkdir(parents=True, exist_ok=True)
    prev = read_run(workspace_base, run_id) or {}
    now_iso = datetime.now(timezone.utc).isoformat()
    epochs: list[dict[str, Any]] = list(prev.get("epochs") or [])
    if epoch is not None:
        rec = next((e for e in epochs if isinstance(e, dict) and e.get("epoch") == epoch), None)
        if rec is None:
            epochs.append(
                {
                    "epoch": epoch,
                    "startedAt": now_iso,
                    "conversationId": conversation_id,
                    "executor": executor,
                }
            )
        else:
            # 同代重试：刷新开始时间与执行体，保留原始条目语义（不是新一代）
            rec.update(
                {
                    "startedAt": now_iso,
                    "conversationId": conversation_id,
                    "executor": executor,
                }
            )
    entry = {
        "runId": run_id,
        "projectId": project_id,
        "stageId": stage_id,
        "conversationId": conversation_id,
        "attempt": attempt,
        "goalRef": goal_ref,
        "createdAt": prev.get("createdAt") or now_iso,
        "epochs": epochs,
    }
    if "manifest" in prev:
        entry["manifest"] = prev["manifest"]
    target = d / f"{run_id}.json"
    fd, tmp = tempfile.mkstemp(dir=str(d), prefix=".tmp-", suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(entry, fh, ensure_ascii=False)
        os.replace(tmp, target)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return target


def read_run(workspace_base: Path | str, run_id: str) -> dict | None:
    """读单个 run 条目；不存在/损坏返回 None。"""
    p = runs_dir(workspace_base) / f"{run_id}.json"
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def latest_run_id(
    workspace_base: Path | str, project_id: str, stage_id: str
) -> str | None:
    """该 (projectId, stageId) 最近一次登记的 runId；没有则 None。

    「最近」用条目里的 ``createdAt`` 比较，缺失/解析失败的条目按最旧处理（mtime 兜底），
    不依赖目录遍历顺序。
    """
    d = runs_dir(workspace_base)
    if not d.is_dir():
        return None
    best: tuple[str, str] | None = None
    for p in d.glob("*.json"):
        try:
            entry = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(entry, dict):
            continue
        if entry.get("projectId") != project_id or entry.get("stageId") != stage_id:
            continue
        rid = entry.get("runId") or p.stem
        created = str(entry.get("createdAt") or "")
        if not created:
            try:
                created = datetime.fromtimestamp(
                    p.stat().st_mtime, tz=timezone.utc
                ).isoformat()
            except OSError:
                created = ""
        if best is None or created >= best[0]:
            best = (created, rid)
    return best[1] if best is not None else None


# ---------------------------------------------------------------------------
# ADR-016 P1b：接管现场 —— 文件系统实测 manifest
# ---------------------------------------------------------------------------

# 扫描时跳过的噪声目录（版本库元数据 / 依赖 / 构建产物）。它们不是「上一代劳动成果」，
# 列进清单只会把 prompt 撑爆，还会让模型误以为 node_modules 是产物。
MANIFEST_SKIP_DIRS = frozenset(
    {".git", "node_modules", "__pycache__", ".venv", "venv", ".mypy_cache", ".pytest_cache"}
)
MANIFEST_LIMIT = 200


def snapshot_manifest(workspace_dir: Path | str, limit: int = MANIFEST_LIMIT) -> list[dict[str, Any]]:
    """从文件系统**实测**当前 workspace 的文件清单。

    为什么不信 trace 自述：trace 说「已完成」的可能是写到一半的临时文件；只有目录里
    真实存在的文件 + 大小 + mtime 才能证明上一代留下了什么。这是接管代判断「哪些已完成」
    的唯一数据来源（ADR-016 D5）。

    返回按相对路径排序的 ``[{"path", "size", "mtime"}]``，最多 ``limit`` 条
    （超限由调用方在 prompt 里标注「已截断」，不能假装清单完整）。
    """
    root = Path(workspace_dir)
    if not root.is_dir():
        return []
    out: list[dict[str, Any]] = []
    # 遍历先序不等于字典序（根目录文件先于子目录），先收齐再排序；硬上限防超大仓库。
    scan_cap = max(limit * 20, 2000)
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in MANIFEST_SKIP_DIRS)
        for name in sorted(filenames):
            if name.startswith(".tmp-"):
                continue
            full = Path(dirpath) / name
            try:
                st = full.stat()
            except OSError:
                continue
            rel = full.relative_to(root).as_posix()
            out.append(
                {
                    "path": rel,
                    "size": int(st.st_size),
                    "mtime": datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat(),
                }
            )
            if len(out) >= scan_cap:
                break
        if len(out) >= scan_cap:
            break
    out.sort(key=lambda f: f["path"])
    return out[:limit]


def record_manifest(
    workspace_base: Path | str,
    run_id: str,
    files: list[dict[str, Any]],
    *,
    epoch: int | None = None,
) -> None:
    """把实测 manifest 写回 ``_runs/<runId>.json``（旁路，失败不抛）。

    覆盖式：``manifest`` 是「接管那一刻的现场快照」，不是历史累积（历史在 epochs[]）。
    """
    try:
        d = runs_dir(workspace_base)
        d.mkdir(parents=True, exist_ok=True)
        entry = read_run(workspace_base, run_id) or {"runId": run_id}
        entry["manifest"] = {
            "epoch": epoch,
            "takenAt": datetime.now(timezone.utc).isoformat(),
            "files": files,
        }
        target = d / f"{run_id}.json"
        fd, tmp = tempfile.mkstemp(dir=str(d), prefix=".tmp-", suffix=".json")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(entry, fh, ensure_ascii=False)
            os.replace(tmp, target)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
    except OSError:
        pass


def format_manifest_block(
    files: list[dict[str, Any]],
    *,
    epoch: int,
    truncated: bool = False,
) -> str:
    """把实测清单格式化成接管 prompt 段（ADR-016 D5 / ADR-014 系统注入）。

    这是**系统注入**，不属于团队的 teamConventions——团队不可改写它，
    也不允许模型把清单里的条目当作「可以删掉」的建议。
    """
    lines = [
        "【接管续做（ADR-016）】",
        f"你是本阶段的第 {epoch} 代执行体：前一代执行体在执行中被中断，workspace 保留了现场。",
        "不要清空、重建或回滚 workspace；下面的清单来自**文件系统实测**（不是执行体自述），",
        "代表前一代已经留下的文件。请先核对这些文件是否可用，然后只补做未完成的部分；",
        "已完成且可用的文件不要推倒重来，除非清单之外的事实证明它不可用。",
        "",
        f"已完成清单（实测 {len(files)} 个文件{'，已截断' if truncated else ''}；按路径排序）：",
    ]
    if not files:
        lines.append("- （workspace 中没有任何文件：前一代未落盘，从阶段任务开头做起）")
    else:
        for f in files:
            lines.append(f"- {f.get('path')}  ({f.get('size')} B, {f.get('mtime')})")
    return "\n".join(lines)


def candidate_keys(
    workspace_base: Path | str,
    *,
    project_id: str,
    stage_id: str,
    conversation_id: str,
    run_id: str | None = None,
) -> list[str]:
    """产物寻址的候选目录键（按优先级、去重）。

    顺序：显式 runId → 该阶段最新 run → conversation_id（旧数据/沙箱目录）。
    """
    keys: list[str] = []
    if run_id:
        keys.append(run_id)
    latest = latest_run_id(workspace_base, project_id, stage_id)
    if latest:
        keys.append(latest)
    keys.append(conversation_id)
    seen: set[str] = set()
    out: list[str] = []
    for k in keys:
        if k not in seen:
            seen.add(k)
            out.append(k)
    return out