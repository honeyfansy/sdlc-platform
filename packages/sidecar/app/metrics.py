"""sidecar 运行指标（Phase 3 弹性伸缩采集源，deployment-architecture.md §5.2）。

- :class:`InFlightGauge` —— 线程安全的 in-flight stage executions 计数器：
  路由层 ``run_stage`` 以 inc/dec 包裹，经 ``GET /v1/metrics/in-flight`` 暴露
  （见 ``main.py``）。这是 sidecar 弹性伸缩的**首选指标**——每个 stage =
  一次 OpenHands conversation = 一串 LLM 调用，in-flight 直接度量 AI 执行瓶颈，
  比 QPS/CPU 更早反映排队（报告 §5.1）。

- 并发上限：与信号量同源（``concurrency.get_max_concurrent``，正式名
  ``DLC_MAX_CONCURRENT_STAGES``，默认 4）。HPA 阈值按「in-flight 接近
  max_concurrency 的 80% 持续 3min」扩容（SCALING.md §3）。历史缺陷：本模块
  曾自读 ``DLC_SIDECAR_MAX_CONCURRENCY``（默认 40），而真实闸门是 4，
  导致 utilization 永远不到 80%、扩容永不触发（ADR-011 D1）。不要再在本
  模块单独读环境变量。

零契约变更：本模块只读计数，不改变任何既有端点/响应体；新增端点见 main.py。
"""

from __future__ import annotations

import threading

from .concurrency import get_max_concurrent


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
    """并发上限 —— 委托给 concurrency 的单一读取点（ADR-011 D1）。"""
    return get_max_concurrent()


# 进程级单例（与 get_executor() 同风格：路由层直接引用；测试可重建实例验证计数）。
_GAUGE = InFlightGauge()


def get_in_flight_gauge() -> InFlightGauge:
    """进程级 in-flight 仪表。"""
    return _GAUGE
