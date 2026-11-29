# sidecar — Python 边车（独立项目，非 pnpm workspace）

> 契约冻结方案-S0 §四：`sidecar` 是 Python 项目，**不进 pnpm workspace**
> （`pnpm-workspace.yaml` 通过 `!packages/sidecar` 明确排除）。

## 定位

- 编排层 5 语义模块（orc-*）+ api + worker 均为 TS 包（@dlc/*），本目录是唯一的 Python 侧组件。
- 职责（按 S0 定案）：作为**独立边车进程**运行，承载 Python 生态工具
  （如 datamodel-code-generator 产物消费、pydantic 校验、后续 LLM 相关 Python SDK 等），
  与 TS 编排层通过契约文件/HTTP 交互，**不自建锁**（AT-4）。

## 与 contracts 的共享契约

- 三端生成链（S0-2）产物之一 `packages/contracts/src/generated/generated.py`（pydantic model，
  由 `datamodel-code-generator` 从 28 个 `*.schema.json` 生成，**git 跟踪、禁止手改**）供本目录消费。
- 生成命令：`pnpm --filter @dlc/contracts generate:py`（依赖本机 Python 环境）。

## 运行环境（S0 定案）

- 独立 venv + `requirements.txt`（精确版本锁定：`datamodel-code-generator==0.76.0`、`pydantic==2.12.5`）。
- 初始化示例：

```bash
cd sidecar
python3 -m venv .venv
source .venv/bin/activate
pip install -r ../packages/contracts/requirements.txt
```

> 注：`requirements.txt` 当前放在 `packages/contracts/` 下（S0-2 生成链依赖锁定），
> S0 完成后可随 sidecar 迁移/复制。

## 执行器选择（#1 默认真 AI）

- **默认执行体 = OpenHandsExecutor（真 AI）**：`DLC_EXECUTOR` 缺省即 `openhands`，
  经 Agent Server REST 驱动 OpenHands agent 真实完成阶段任务（沙箱 + 多步工具 + 事件流 + hooks 门禁）。
- **MockExecutor 仅显式启用**：`DLC_EXECUTOR=mock`（确定性产出、无外部依赖，**仅测试/CI 用**；
  `DLC_MOCK_RESULT_STATUS` 可覆盖四值业务状态，供集成验证 AT-6）。

## 目录占位

- 本目录当前仅此 README；Python 源码、pyproject/依赖清单由后续任务（P 阶段 / S0-2 收尾）落盘。
