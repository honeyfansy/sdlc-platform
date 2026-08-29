# AT-4 合规样例：边车不建锁；跨实例互斥交给编排层 01 的 DB 租约（ADR-003 争议③）
import time


class Runner:
    def run(self) -> str:
        # 幂等执行，无需自建锁
        time.sleep(0.01)
        return "ok"
