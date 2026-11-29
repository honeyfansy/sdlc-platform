/**
 * @dlc/authorize — 权限服务（叶子包，零 @dlc 依赖）。
 * 判定引擎为纯函数；策略存储与审计仓储由后续子步骤接入。
 */
export const PACKAGE_NAME = '@dlc/authorize';
export const PACKAGE_VERSION = '0.1.0';

export * from './types.js';
export * from './engine.js';
export * from './repository.js';
