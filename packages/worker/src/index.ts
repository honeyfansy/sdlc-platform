/**
 * @dlc/worker — Temporal worker（ADR-001：Temporal 编排底座）。
 *
 * 职责：执行引擎（Workflow = 流程 DAG 解释执行；Activity = 阶段执行单元），
 * 断点续跑（durable execution）/ 心跳 / 重试策略 / 人工把关 Signal / 防双跑 Client。
 *
 * 模块划分：
 *  - workflow-logic.ts  纯逻辑（Kahn 拓扑 / readiness 门 / 状态转移纯函数；sandbox 安全）
 *  - workflows.ts       Temporal Workflow（sdlcPipelineWorkflow + Signal/Query 定义）
 *  - activities.ts      Temporal Activity（executeStageActivity：边车+门禁+人工把关登记）
 *  - worker.ts          Worker 启动（组合根装配，createWorker）
 *  - client.ts          Client 启动（startPipeline，REJECT_DUPLICATE 防双跑）
 *  - temporal-flow-engine.ts  FlowEngine 接口的 Temporal 实现（TemporalFlowEngine，api 组合根接入）
 */
export * from './workflow-logic.js';
export * from './workflows.js';
export * from './activities.js';
export * from './worker.js';
export * from './client.js';
export * from './temporal-flow-engine.js';

export const PACKAGE_NAME = '@dlc/worker';
export const PACKAGE_VERSION = '0.1.0';
