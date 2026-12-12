/**
 * @dlc/observability — M-XCUT-01 观测横切（P7 落地）
 * 职责：span 树（trace→stage→gate/human-gate→tool-call）、OTLP→Langfuse（版本 4 头 + 207 解析）、
 * 事件 Claim Check（TraceSummary 计数权威源 = JSONL 事实文件）、BHS 计算、成本归因（最小）。
 * 观测全程旁路：不阻塞主流程、不改变流程语义；真实 Langfuse 接入留集成阶段（HttpOtlpExporter
 * 默认不启用，需显式 endpoint 或 DLC_OTLP_ENDPOINT env）。
 */

export const PACKAGE_NAME = '@dlc/observability';
export const PACKAGE_VERSION = '0.1.0';

export * from './span-tree.js';
export * from './jsonl-sink.js';
export * from './liveness.js';
export * from './bhs.js';
export * from './cost.js';
export * from './metrics.js';
export * from './otlp.js';
export * from './impl.js';
