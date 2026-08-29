/**
 * @dlc/api — Fastify 控制面（S0-3 空骨架）。
 * 职责：Dashboard 数据协议（读取 pipeline.json + .status，契约#6）、写命令入口
 * （approve/reject/request-changes/retry-stage，均须携带 requestId，AT-5）、
 * GATE_BLOCKED 一律 200 业务体（AT-6）。
 * 实现见 P 阶段；当前仅占位导出。
 */

export const PACKAGE_NAME = '@dlc/api';
export const PACKAGE_VERSION = '0.1.0';
