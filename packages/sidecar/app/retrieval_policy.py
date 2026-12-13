"""阶段检索策略（F-302 / ADR-013 §七）：人机阶段只读检索，AI 驱动阶段关闭。

裁决口径：检索按**阶段分档**，不是一刀切。

- 人机阶段（prepare / requirement / architecture / test-strategy）：人主导、AI 辅助起草，
  允许**只读**检索（贴参考资料是人的正常动作，检索只是省打字）；
- AI 驱动阶段（develop / code-review / test / document）：上下文封闭，**不检索**。检索片段
  会被当成「工程事实」引用，与仓库真实状态冲突时 AI 分辨不了，门禁（编译/单测/review）也查不出来。

实现口径：本模块只看 stageId 出一个布尔量；平台侧是唯一决策点，边车不自作主张。
覆盖用环境变量（流程模板需要时由编排层透传）：

- ``DLC_AI_DRIVEN_STAGES``：覆盖关闭集（逗号分隔；缺省用内置 4 个）
- ``DLC_RETRIEVAL_ALLOW_STAGES``：逃生阀（逗号分隔；显式放开某些阶段，需审计）
"""

from __future__ import annotations

import os

AI_DRIVEN_STAGES: tuple[str, ...] = ("develop", "code-review", "test", "document")

_AI_STAGES_ENV = "DLC_AI_DRIVEN_STAGES"
_ALLOW_ENV = "DLC_RETRIEVAL_ALLOW_STAGES"


def _split_env(name: str) -> tuple[str, ...] | None:
    raw = os.environ.get(name)
    if raw is None or raw.strip() == "":
        return None
    return tuple(item.strip() for item in raw.split(",") if item.strip())


def ai_driven_stages() -> tuple[str, ...]:
    """当前关闭集（env 覆盖优先）。"""
    return _split_env(_AI_STAGES_ENV) or AI_DRIVEN_STAGES


def retrieval_allowed(stage_id: str) -> bool:
    """该阶段是否允许检索（边车只吃这个布尔量）。"""
    stage = (stage_id or "").strip()
    allowed = _split_env(_ALLOW_ENV) or ()
    if stage in allowed:
        return True
    return stage not in ai_driven_stages()


def retrieval_mode(stage_id: str) -> str:
    """``read-only`` / ``closed``（审计与日志用）。"""
    return "read-only" if retrieval_allowed(stage_id) else "closed"


def explain(stage_id: str) -> str:
    """一句话说明判定依据（写进 run trace，便于事后追为什么关了检索）。"""
    if retrieval_allowed(stage_id):
        return "人机阶段：允许只读检索（不写知识库）"
    return "AI 驱动阶段：上下文封闭，检索片段会被当作工程事实（F-302）"