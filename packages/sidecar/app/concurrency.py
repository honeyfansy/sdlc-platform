"""Phase 4 AI 调用层限流：in-flight 并发信号量（DLC_MAX_CONCURRENT_STAGES）。

架构（deployment-architecture.md §6.3）：sidecar 是「AI 执行瓶颈」的直接度量点——
每个 stage = 一次 OpenHands conversation = 一串 LLM 调用。进程内并发信号量限制
同时进行中的 stage 执行数，超出返回 429（可重试，非业务状态），防打爆上游
Agent Server / LLM 网关。

MVP：单实例进程内 ``threading.BoundedSemaphore``（线程安全；FastAPI 同步路由
跑在线程池，acquire/release 与执行线程一致）。多副本共享计数（Redis 分布式
信号量）留 TODO（配合会话亲和路由后做）。

env：
- ``DLC_MAX_CONCURRENT_STAGES`` —— 并发上限（默认 4）。
"""

from __future__ import annotations

import logging
import os
import threading

logger = logging.getLogger(__name__)

_DEFAULT_MAX_CONCURRENT = 4
_MAX_CONCURRENT_ENV = "DLC_MAX_CONCURRENT_STAGES"


class ConcurrencyLimiter:
    """in-flight stage executions 并发信号量：acquire 不阻塞、超限即 False。"""

    def __init__(self, max_concurrent: int) -> None:
        if max_concurrent < 1:
            raise ValueError(f"max_concurrent 必须 >= 1，收到 {max_concurrent!r}")
        self.max_concurrent = max_concurrent
        self._sem = threading.BoundedSemaphore(max_concurrent)

    def try_acquire(self) -> bool:
        """尝试占用一个执行槽；满则立即返回 False（不排队）。"""
        return self._sem.acquire(blocking=False)

    def release(self) -> None:
        """归还执行槽（与 try_acquire 成对，finally 中调用）。"""
        self._sem.release()


_limiter: ConcurrencyLimiter | None = None
_limiter_lock = threading.Lock()  # arch:allow-lock 进程内单例惰性初始化互斥（非分布式锁；分布式信号量留 Redis TODO）


def get_stage_limiter() -> ConcurrencyLimiter:
    """进程级单例：并发上限读 ``DLC_MAX_CONCURRENT_STAGES``（默认 4）。

    非法值（非正整数）回退默认并记 warning。单例在进程生命周期内固定——
    环境变量只在首次创建时生效（测试用 ``reset_stage_limiter`` 重建）。
    """
    global _limiter
    with _limiter_lock:
        if _limiter is None:
            raw = os.environ.get(_MAX_CONCURRENT_ENV, "").strip()
            limit = _DEFAULT_MAX_CONCURRENT
            if raw:
                try:
                    limit = int(raw)
                except ValueError:
                    logger.warning(
                        "忽略非法 %s=%r，回退默认 %d", _MAX_CONCURRENT_ENV, raw, limit
                    )
                if limit < 1:
                    logger.warning(
                        "%s=%r 必须 >= 1，回退默认 %d", _MAX_CONCURRENT_ENV, raw, limit
                    )
                    limit = _DEFAULT_MAX_CONCURRENT
            _limiter = ConcurrencyLimiter(limit)
        return _limiter


def reset_stage_limiter() -> None:
    """重置进程级单例（仅测试用：环境变量变更后重建信号量）。"""
    global _limiter
    with _limiter_lock:
        _limiter = None
