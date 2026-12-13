"""ADR-015 P0：侧车进程内取消登记表。

职责边界（重要）：
- **真正的止损判定在编排层**：workflow 收到 cancelStage / abortPipeline 后取消 activity，
  阶段落 `failed` + `failure.code=USER_CANCELED`。侧车不负责决定「这算不算失败」。
- 侧车这里只做一件事：**别让已经没人要的执行继续烧 token**。activity 被取消后 HTTP 连接
  断开，但同步执行体（CLI runner / OpenHands）不会因此停止，所以需要这条旁路：
  编排层在取消时额外打一次 `POST /v1/stages/{id}/cancel`，执行体的轮询循环看到标记后
  主动停远端 run 并收口。

为什么是进程内内存表而不是外部存储：
- 侧车是「一 run 一沙箱」的短生命周期进程（ADR-011），取消是**同进程内**的即时信号，
  跨副本共享没有意义（别的副本上根本没有这个 run）。
- 不做持久化：进程重启后 run 已经没了，取消标记跟着消失是正确的。

并发安全：执行体在线程里跑（FastAPI 同步 def），用 `threading.Lock` 保护字典。
"""

from __future__ import annotations

import threading
from typing import Iterable

_LOCK = threading.Lock()
# key = conversation_id（一次 stage run 的稳定身份；同一 stage 在不同项目下不同）
_CANCEL_FLAGS: dict[str, threading.Event] = {}
# conversation_id → stage_id（供「按 stage 取消」的粗粒度请求反查）
_CONVERSATION_STAGE: dict[str, str] = {}


def register(conversation_id: str, stage_id: str) -> threading.Event:
    """run 开始时登记一个取消位（重复登记幂等，保留已有标记）。"""
    with _LOCK:
        event = _CANCEL_FLAGS.get(conversation_id)
        if event is None:
            event = threading.Event()
            _CANCEL_FLAGS[conversation_id] = event
        _CONVERSATION_STAGE[conversation_id] = stage_id
        return event


def unregister(conversation_id: str) -> None:
    """run 结束时清理（不清理会随副本存活期无界增长）。"""
    with _LOCK:
        _CANCEL_FLAGS.pop(conversation_id, None)
        _CONVERSATION_STAGE.pop(conversation_id, None)


def request_cancel(
    *,
    conversation_id: str | None = None,
    stage_id: str | None = None,
) -> list[str]:
    """登记取消请求，返回被命中的 conversation_id 列表。

    命中规则：
    - 给了 conversation_id → 只打这一个（精确，编排层正常路径）；
    - 只给 stage_id → 打该 stage 下所有在飞 run（人工在 UI 上按阶段取消时的兜底）；
    - 都没给 → 不命中（返回空，避免「一键全停」这种误伤面）。
    """
    hit: list[str] = []
    with _LOCK:
        if conversation_id is not None:
            event = _CANCEL_FLAGS.get(conversation_id)
            if event is not None:
                event.set()
                hit.append(conversation_id)
        elif stage_id is not None:
            for conv_id, stage in _CONVERSATION_STAGE.items():
                if stage != stage_id:
                    continue
                event = _CANCEL_FLAGS.get(conv_id)
                if event is not None:
                    event.set()
                    hit.append(conv_id)
    return hit


def is_cancel_requested(conversation_id: str) -> bool:
    """执行体轮询用：该 run 是否已被要求取消。"""
    with _LOCK:
        event = _CANCEL_FLAGS.get(conversation_id)
    return event is not None and event.is_set()


def in_flight() -> Iterable[str]:
    """只读：当前登记的 run（测试/观测用）。"""
    with _LOCK:
        return list(_CANCEL_FLAGS.keys())


def reset_for_tests() -> None:
    """测试专用：清空全部状态（生产路径不要调用）。"""
    with _LOCK:
        _CANCEL_FLAGS.clear()
        _CONVERSATION_STAGE.clear()