/**
 * @dlc/orc-config — M-ORC-05 配置管理（P2 落地）。
 *
 * 职责：F-1000a 阶段库（9 预置阶段）+ F-1001~1003 三层配置合并（门禁只严不松）+
 * F-1005 流程模板校验 + F-1004 版本化发布 + 快照解析下发。
 * 配置只经 orc-flow 下发（AT-2：orc-gate / orc-human 禁侧读配置库）。
 * 依赖边界（AT-1）：仅 import @dlc/contracts + @dlc/contracts-internal。
 */

export const PACKAGE_NAME = '@dlc/orc-config';
export const PACKAGE_VERSION = '0.1.0';

export * from './errors.js';
export * from './stage-library.js';
export * from './stage-schema-library.js';
export * from './template-repository.js';
export * from './merger.js';
export * from './validator.js';
export * from './config-service.js';
export * from './postgres-template-repository.js';
export * from './gate-profile.js';
export * from './postgres-gate-profile-repository.js';
