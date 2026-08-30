/**
 * @dlc/contracts — 接缝契约单一事实源（S0-2 生成链 + S0-3 包入口）
 *
 * 对外暴露：
 *  - 生成类型（src/generated/types.ts，由 20 个 *.schema.json 生成，禁止手改）
 *  - L1 ajv 运行时校验（validate.ts：validator / validate / validateStageResult）
 *  - AT-6 HTTP 映射（http-mapping.ts：GATE_BLOCKED 一律 200 业务体）
 *  - AT-5 写命令 requestId 断言（runtime/assert-request-id.ts）
 *  - 人工 Gate 三档 tier 判定（runtime/human-gate-tier.ts）
 */
export * from './generated/types.js';
export * from './validate.js';
export * from './http-mapping.js';
export * from './runtime/assert-request-id.js';
export * from './runtime/human-gate-tier.js';

/** 契约冻结版本（S0-1 定稿基线，contractVersion=v1） */
export const CONTRACT_VERSION = 'v1' as const;
