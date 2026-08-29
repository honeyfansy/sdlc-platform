/**
 * @dlc/orc-gate — M-ORC-02 门禁编排（S0-3 空骨架）。
 * 职责：L1 JSON Schema / L2 OPA-grep 规则 / L3 LLM 标志三层质量门禁；
 * 门禁结果（GateReport）一律回写 pipeline.json（契约#2），GATE_BLOCKED 走 200 业务体（AT-6）。
 * 实现见 P 阶段；当前仅占位导出。
 */

export const PACKAGE_NAME = '@dlc/orc-gate';
export const PACKAGE_VERSION = '0.1.0';
