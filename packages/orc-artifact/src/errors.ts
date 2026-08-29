/**
 * M-ORC-04 产物契约库 — 错误类型。
 *
 * 约定：错误一律 throw（接缝签名无错误联合返回），调用方按类型捕获。
 *   - resolve 缺内容 → ArtifactNotFoundError
 *   - resolve 校验不一致 → ArtifactChecksumError
 *   - put 版本串不可解析 → ArtifactVersionError
 *   - 存储键非法（路径穿越/绝对路径/空） → ArtifactKeyError
 */

export class ArtifactError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** 产物内容在存储后端不存在（resolve/get 时抛出） */
export class ArtifactNotFoundError extends ArtifactError {}

/** 产物内容与引用 checksum 不一致（完整性校验失败，疑似损坏/篡改/陈旧引用） */
export class ArtifactChecksumError extends ArtifactError {}

/** 版本串不支持/不可递增（put 校验版本格式时抛出） */
export class ArtifactVersionError extends ArtifactError {}

/** 存储键非法（空键、绝对路径、路径穿越段等） */
export class ArtifactKeyError extends ArtifactError {}
