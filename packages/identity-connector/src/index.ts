/**
 * @dlc/identity-connector — 身份连接器（叶子包，零 @dlc 依赖）。
 * 只做结构差异检测与分类；外部 API 适配由组合层提供。
 */
export const PACKAGE_NAME = '@dlc/identity-connector';
export const PACKAGE_VERSION = '0.1.0';

export * from './types.js';
export * from './diff.js';
export * from './executor.js';
