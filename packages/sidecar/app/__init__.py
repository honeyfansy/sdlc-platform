"""DLC sidecar — Python 工具层边车（M-TOOL-01，I-20/21/22）。

独立 Python 项目（非 pnpm workspace），以 HTTP 契约服务编排层：
- POST /v1/stages/run        执行阶段 → StageResult（+ conversationId）
- POST /v1/stages/{id}/confirm  动作级确认（ConfirmationPolicy，MVP 桩）
- GET  /v1/health            健康检查（DLC_MODEL_TEMPLATE 断言，防模型连接漂移）
"""

__version__ = "0.1.0"
