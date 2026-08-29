"""确定性 conversation_id 生成（M-TOOL-01，幂等/续跑锚点）。

conversation_id = uuid5(namespace, f"{projectId}/{stageId}/{goalRef or ''}")：
同一 (projectId, stageId, goalRef) 组合在任何时刻推导出同一个 uuid5，
供编排层幂等重放（同请求重试不产生新会话）与后续 OpenHands 会话续跑复用。
"""

from __future__ import annotations

import uuid

# 固定自定义 namespace（独立于任何 URL 语义，稳定可复现）。
_NAMESPACE = uuid.uuid5(uuid.NAMESPACE_URL, "dlc.sidecar.conversation.v1")


def generate_conversation_id(
    project_id: str, stage_id: str, goal_ref: str | None = None
) -> str:
    """由 (projectId, stageId, goalRef) 确定性推导 conversation_id（uuid5，返回 36 字符）。"""
    key = f"{project_id}/{stage_id}/{goal_ref or ''}"
    return str(uuid.uuid5(_NAMESPACE, key))
