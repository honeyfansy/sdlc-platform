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
) -> Path:
    """登记一个 run（幂等覆盖）。返回索引文件路径。

    走「临时文件 + os.replace」原子写：崩溃时不会留下半份 JSON 让端点读崩。
    调用方应把本函数当**旁路**——登记失败不应阻断阶段执行。
    """
    d = runs_dir(workspace_base)
    d.mkdir(parents=True, exist_ok=True)
    entry = {
        "runId": run_id,
        "projectId": project_id,
        "stageId": stage_id,
        "conversationId": conversation_id,
        "attempt": attempt,
        "goalRef": goal_ref,
        "createdAt": datetime.now(timezone.utc).isoformat(),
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