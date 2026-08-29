# @dlc/contracts-internal — 编排层内部接缝（服务接口）冻结 v1

> 定位：5 个编排模块（M-ORC-01~05）+ 观测横切（M-XCUT-01）+ 工具层接入（M-TOOL-01）之间的
> **内部服务接口契约**。纯 TypeScript 类型，无运行时实现。

## 与 @dlc/contracts 的关系

| 包 | 内容 | 语言边界 | 消费方 |
|---|---|---|---|
| `@dlc/contracts` | 数据契约（20 schema + 生成类型 + L1 ajv 校验） | TS↔Python（边车 HTTP）、L1 校验 | 全部包 |
| `@dlc/contracts-internal` | 服务接缝（依赖注入接口 + 运行时消息类型） | 仅 TS（编排层内部） | orc-* 五模块 + observability |

## 组合模型（依赖倒置）

1. 每个 orc-* 包只 import `@dlc/contracts`（数据）+ `@dlc/contracts-internal`（本接口），**绝不 import 其他 orc-* 包的实现**（AT-1 强制）。
2. 各模块通过**构造器注入**接收依赖接口实例，单测用内存 mock 实现接口即可，互不阻塞。
3. 物理组合（真实实现接线）在集成阶段由组合根（`@dlc/api` / `@dlc/worker`）完成。

## 依赖方向（单向无环，ADR-002/003/004/005）

```
orc-flow(01) ──注入──▶ GateChain(02) / HITLOrchestrator(03) / ArtifactStore(04)
     │                  / ConfigService(05) / ToolExecutor(TOOL) / Observability(XCUT)
orc-gate(02) ──注入──▶ ArtifactStore(04) / Observability(XCUT)
orc-human(03) ──注入──▶ ArtifactStore(04) / Observability(XCUT)
orc-artifact(04) / orc-config(05) / observability(XCUT) = 叶子，无编排内依赖
```

## 接口清单（详见 src/seams.ts）

| 接口 | 模块 | 关键方法 |
|---|---|---|
| `FlowEngine` | M-ORC-01 流程引擎 | start / retryStage / submitDecision / applyPause |
| `GateChain` | M-ORC-02 门禁 | run（L1→L2→L3 短路）/ driftCheck |
| `HITLOrchestrator` | M-ORC-03 人工 | requestHumanGate |
| `ArtifactStore` | M-ORC-04 产物 | put（幂等覆盖写）/ resolve / head / delete |
| `ConfigService` | M-ORC-05 配置 | mergeAndLock / validate / publish / resolveStageConfig |
| `Observability` | M-XCUT-01 观测 | emit / emitBatch / summarize / flush |
| `ToolExecutor` | M-TOOL-01 工具层 | executeStage / health |

## 版本约定

- 接缝变更 = 破坏性契约变更，走 contractVersion 递增 + ADR（与数据契约同规）。
- 冻结基线 v1：2026-08-29，随 S0 契约冻结一并生效。
