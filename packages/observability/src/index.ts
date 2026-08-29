/**
 * @dlc/observability — M-XCUT-01 观测横切（P7 空骨架）。
 * 职责：span 树（trace→stage→gate/human-gate→tool-call）、OTLP→Langfuse（版本 4 头 + 207 解析）、
 * 事件 Claim Check（TraceSummary 计数权威源 = JSONL 事实文件）、BHS 计算、单任务级熔断、成本治理。
 * 实现见 P7；当前仅占位导出，保证 monorepo 管线（build/lint/test）可跑通。
 */

export const PACKAGE_NAME = '@dlc/observability';
export const PACKAGE_VERSION = '0.1.0';
