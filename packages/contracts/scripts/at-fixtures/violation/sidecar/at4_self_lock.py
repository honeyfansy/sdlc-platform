# AT-4 违规样例：边车自建锁（锁载体必须为编排层 01 的 DB 租约，ADR-003 争议③）
import threading
import fcntl


class Runner:
    def __init__(self) -> None:
        self._lock = threading.Lock()  # ✗ 自建线程锁
        self._file = open("/tmp/lock.dat", "w")

    def run(self) -> None:
        fcntl.flock(self._file, fcntl.LOCK_EX)  # ✗ 自建文件锁
        with self._lock:  # ✗ 自建锁
            self._file.write("ok")
