"""agent 执行轨迹日志回收（弱观测：日志，非指标，不依赖 Langfuse）。

对应系统架构设计报告 §6 观测流「对话事件（OpenHands 事件流）→ 边车实例本地
JSONL」：把 agent 一次阶段执行的过程性日志（conversation 轮询快照 + 终态 +
执行元数据）append-only 追加到本地 JSONL，供人工排查 / 回放 / 审计。

与 observability（平台级 TraceEvent 粗粒度事件）区分：
- 平台观测（TS @dlc/observability）＝ stage / gate / human-gate / heartbeat 等**编排层粗粒度事件**；
- 本模块 ＝ **agent 内部执行轨迹**（LLM 级过程），是「日志」不是「指标」。

旁路原则：写失败只记 warning，不抛、不阻断主流程（与观测流①~⑥同语义，架构报告 T-06/PD-08）。

完整 per-step OpenHands 事件流（``/events/search`` 游标分页）为后续增强点——
需确认 agent-canvas 确切事件端点后接入；本模块已按「追加 JSONL」预留同一落点，
届时只需在轮询循环里追加拉取事件流并 write 同一文件，落盘格式不变。
"""

from __future__ import annotations

import json
import logging
import re
from pathlib import Path

logger = logging.getLogger(__name__)

# conversation_id 为 uuid5（36 字符含横线），文件名做保守净化防路径注入。
_SAFE_RE = re.compile(r"[^A-Za-z0-9._-]")


def _safe(segment: str) -> str:
    out = _SAFE_RE.sub("_", segment)
    return out or "_"


def append_trace(traces_dir: Path, conversation_id: str, entry: dict) -> None:
    """把一条执行轨迹追加写本地 JSONL（``{traces_dir}/{conversation_id}.jsonl``）。

    - 目录不存在自动建（mkdir -p）；
    - 每行一条 JSON（ensure_ascii=False 保留中文；不可序列化值走 ``default=str`` 兜底）；
    - 写失败（OSError，含权限/磁盘满）只记 warning 并返回——旁路，绝不抛异常穿透执行路径。
    """
    try:
        traces_dir.mkdir(parents=True, exist_ok=True)
        path = traces_dir / f"{_safe(conversation_id)}.jsonl"
        line = json.dumps(entry, ensure_ascii=False, default=str)
        with path.open("a", encoding="utf-8") as fh:
            fh.write(line + "\n")
    except OSError as exc:
        logger.warning("agent trace 写失败（旁路）conv=%s: %s", conversation_id, exc)


def read_trace_tail(
    traces_dir: Path, conversation_id: str, limit: int = 50
) -> list[dict]:
    """读取某会话执行轨迹 JSONL 的最近 ``limit`` 条（ADR-015 P1 阶段内进度，只读旁路）。

    - 缺失/不可读 → 空列表（不抛错）；
    - 坏行跳过；
    - 按文件顺序返回最后 limit 条（时间正序）。
    """
    try:
        path = traces_dir / f"{_safe(conversation_id)}.jsonl"
        if not path.is_file():
            return []
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []
    out: list[dict] = []
    for line in lines[-max(limit, 1):]:
        trimmed = line.strip()
        if not trimmed:
            continue
        try:
            parsed = json.loads(trimmed)
        except ValueError:
            continue
        if isinstance(parsed, dict):
            out.append(parsed)
    return out
