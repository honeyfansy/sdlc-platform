/**
 * @dlc/org — 组织与需求管理域（应用层业务域）。
 *
 * 职责：用户/团队/成员/需求/阶段分配的持久化接缝（抽象接口 + InMemory/Postgres 双实现）。
 * 定位：应用层业务域，不属于编排层 orc-*；纯 TS，不跨语言 JSON Schema。
 */
export const PACKAGE_NAME = '@dlc/org';
export const PACKAGE_VERSION = '0.1.0';

export * from './types.js';
export * from './org-repository.js';
export * from './permissions.js';
export * from './default-template.js';
export * from './team-template.js';
export * from './raci-approvers.js';
export * from './approval-rule.js';
export * from './inmemory-org-repository.js';
export * from './postgres-org-repository.js';
