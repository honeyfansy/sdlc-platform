"""共享测试夹具。

#13 OS 级只读：readOnly 测试会把 workspace 树递归 chmod 成只读（等价 chmod -R a-w）。
pytest 在会话结束清理 ``tmp_path`` 时需要删除这些文件/目录，而只读目录无法 unlink
其中的条目——故每个测试结束后统一恢复 owner 写位（只加 u+w，不改 group/other 位），
保证 tmp 清理不被只读权限阻断。
"""

from __future__ import annotations

import os
import stat

import pytest


@pytest.fixture(autouse=True)
def _restore_writable_after_each_test(tmp_path):
    """测试结束后恢复 tmp_path 树的 owner 写位（幂等，只加 u+w）。"""
    yield
    _make_tree_owner_writable(tmp_path)


def _make_tree_owner_writable(root) -> None:
    if not os.path.exists(root):
        return
    # bottomup：先恢复最深层的目录，避免只读目录阻碍遍历子项（walk 本身只需读+执行位，
    # 这里仅防御性排序）。
    for dirpath, dirnames, filenames in os.walk(root, topdown=False):
        for name in dirnames + filenames:
            _add_owner_write(os.path.join(dirpath, name))
    _add_owner_write(root)


def _add_owner_write(path: str) -> None:
    try:
        os.chmod(path, stat.S_IMODE(os.lstat(path).st_mode) | 0o200)
    except OSError:
        pass  # 文件可能已被清理或不可达——尽力而为
