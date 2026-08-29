/**
 * @dlc/orc-artifact — M-ORC-04 产物契约库（存）。
 *
 * 职责（契约#2 / PD-04）：ArtifactRef Claim Check（引用/内容分离）、
 * 版本化血缘（based_on/producedBy/version）、幂等覆盖写（checksum 活动级 at-least-once 配套）、
 * 不可变版本化存储（内容变化 → 新版本对象 + checksum）。
 *
 * 只依赖 @dlc/contracts（数据契约）+ @dlc/contracts-internal（ArtifactStore 接缝，纯类型），
 * 不 import 任何其他 orc-* 包（AT-1）。
 */
export { ArtifactStoreImpl, deriveUri } from './store.js';
export { InMemoryStorage, FileSystemStorage, sanitizeKeyParts } from './storage.js';
export type { StorageBackend } from './storage.js';
export { incrementVersion, isSupportedVersion, parseVersion } from './version.js';
export { sha256, toBuffer } from './checksum.js';
export {
  ArtifactChecksumError,
  ArtifactError,
  ArtifactKeyError,
  ArtifactNotFoundError,
  ArtifactVersionError,
} from './errors.js';

export const PACKAGE_NAME = '@dlc/orc-artifact';
export const PACKAGE_VERSION = '0.1.0';
