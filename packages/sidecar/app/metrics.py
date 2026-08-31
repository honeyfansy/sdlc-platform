"""sidecar 运行指标（Phase 3 弹性伸缩采集源，deployment-architecture.md §5.2）。

- :class:`InFlightGauge` —— 线程安全的 in-flight stage executions 计数器：
  路由层 ``run_stage`` 以 inc/dec 包裹，经 ``GET /v1/metrics/in-flight`` 暴露
  （见 ``main.py``）。这是 sidecar 弹性伸缩的**首选指标**——每个 stage =
  一次 OpenHands conversation = 一串 LLM 调用，in-flight 直接度量 AI 执行瓶颈，
  比 QPS/CPU 更早反映排队（报告 §5.1）。

- 并发上限：默认 40（uvicorn 同步 def 路由的线程池上限，见 main.py:120 注释），
  可用 ``DLC_SIDECAR_MAX_CONCURRENCY`` 覆盖；HPA 阈值按「in-flight 接近
  max_concurrency 的 80% 持续 3min」扩容（SCALING.md §3）。

零契约变更：本模块只读计数，不改变任何既有端点/响应体；新增端点见 main.py。
"""

from __future__ import annotations

import os
import threading

_MAX_CONCURRENCY_ENV = "DLC_SIDECAR_MAX_CONCURRENCY"
_DEFAULT_MAX_CONCURRENCY = 40  # uvicorn 默认线程池上限（同步 def 路由跑在线程池）


class InFlightGauge:
    """线程安全 in-flight 计数器（inc/dec 包裹执行体调用，见 main.run_stage）。"""

    def __init__(self, max_concurrency: int | None = None) -> None:
        self._lock = threading.Lock()  # arch:allow-lock 进程内 in-flight 计数器原子增减互斥（非分布式锁）
        self._in_flight = 0
        self._peak = 0
        self._total = 0
        self._max = (
            max_concurrency if max_concurrency is not None else _read_max_concurrency()
        )

    @property
    def max_concurrency(self) -> int:
        return self._max

    def inc(self) -> None:
        with self._lock:
            self._in_flight += 1
            self._total += 1
            if self._in_flight > self._peak:
                self._peak = self._in_flight

    def dec(self) -> None:
        with self._lock:
            self._in_flight -= 1
            if self._in_flight < 0:
                # 防御：inc/dec 必须成对（run_stage try/finally），负数说明有 bug
                self._in_flight = 0

    def snapshot(self) -> dict:
        """当前快照（GET /v1/metrics/in-flight 响应体）。"""
        with self._lock:
            return {
                "in_flight": self._in_flight,
                "peak": self._peak,
                "total": self._total,
                "max_concurrency": self._max,
                "utilization": round(self._in_flight / self._max, 3) if self._max else 0.0,
            }


def _read_max_concurrency() -> int:
    raw = os.environ.get(_MAX_CONCURRENCY_ENV)
    if raw is None:
        return _DEFAULT_MAX_CONCURRENCY
    try:
        value = int(raw.strip())
        return value if value > 0 else _DEFAULT_MAX_CONCURRENCY
    except ValueError:
        return _DEFAULT_MAX_CONCURRENCY


# 进程级单例（与 get_executor() 同风格：路由层直接引用；测试可重建实例验证计数）。
_GAUGE = InFlightGauge()


def get_in_flight_gauge() -> InFlightGauge:
    """进程级 in-flight 仪表。"""
    return _GAUGE
