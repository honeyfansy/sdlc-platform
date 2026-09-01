"""conversation_id 黄金测试（I4：跨语言一致性锚点，与 tool-client tests/conversation-id.test.ts 对齐）。"""

from __future__ import annotations

from app.conversation import generate_conversation_id


def test_golden_develop_goal():
    assert generate_conversation_id("proj-1", "develop", "goal-x") == (
        "cb4a5035-e507-5960-8654-560a5ba39b21"
    )
