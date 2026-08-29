/**
 * M-ORC-04 产物契约库 — 存储后端抽象（Claim Check 的内容面）。
 *
 * 职责：产物**内容**的读写删，键 = ArtifactRef.uri 指向的存储键（不透明字符串）。
 * 状态/引用（ArtifactRef）只存在 ArtifactStoreImpl 的注册表里，不落这里 —— Claim Check。
 *
 * 两个 MVP 实现（行为一致，REPORT.md 记录）：
 *   - InMemoryStorage    —— 单测/进程内使用（Map<string, Uint8Array>）
 *   - FileSystemStorage  —— 首期本地文件系统（根目录 + 键 → 相对路径，含路径穿越防护）
 *
 * 真实 S3/MinIO 实现留集成阶段（PD-S1：本地 FS → MinIO/S3 兼容 → 云 OSS）。
 */
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ArtifactKeyError, ArtifactNotFoundError } from './errors.js';

export interface StorageBackend {
  /** 写入内容到键（同键覆盖写）；父路径按需创建 */
  put(key: string, content: Uint8Array): Promise<void>;
  /** 读取内容；键不存在抛 ArtifactNotFoundError */
  get(key: string): Promise<Uint8Array>;
  /** 键是否存在 */
  exists(key: string): Promise<boolean>;
  /** 删除键；键不存在时静默成功（幂等） */
  delete(key: string): Promise<void>;
}

/** 键 → 安全路径段列表：拒绝空键/绝对路径/路径穿越（..）段/空段 */
export function sanitizeKeyParts(key: string): string[] {
  if (typeof key !== 'string' || key.length === 0) {
    throw new ArtifactKeyError('存储键不能为空');
  }
  if (key.includes('\0')) {
    throw new ArtifactKeyError(`存储键含非法字符: ${JSON.stringify(key)}`);
  }
  if (key.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(key)) {
    throw new ArtifactKeyError(`存储键不能是绝对路径: ${key}`);
  }
  const parts = key.split(/[\\/]/); // 单分隔符拆分：连续分隔符产生空段，一并拒绝
  if (parts.some((p) => p === '' || p === '.' || p === '..')) {
    throw new ArtifactKeyError(`存储键含非法路径段: ${key}`);
  }
  return parts;
}

function isENOENT(err: unknown): boolean {
  return err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT';
}

/** 进程内 Map 实现（单测/单进程默认）；键规则与 FileSystemStorage 一致（行为一致性） */
export class InMemoryStorage implements StorageBackend {
  private readonly map = new Map<string, Uint8Array>();

  async put(key: string, content: Uint8Array): Promise<void> {
    sanitizeKeyParts(key);
    // 拷贝一份，防止调用方后续修改影响已存内容（不可变语义）
    this.map.set(key, new Uint8Array(content));
  }

  async get(key: string): Promise<Uint8Array> {
    sanitizeKeyParts(key);
    const buf = this.map.get(key);
    if (buf === undefined) {
      throw new ArtifactNotFoundError(`存储键不存在: ${key}`);
    }
    return new Uint8Array(buf);
  }

  async exists(key: string): Promise<boolean> {
    sanitizeKeyParts(key);
    return this.map.has(key);
  }

  async delete(key: string): Promise<void> {
    sanitizeKeyParts(key);
    this.map.delete(key); // 不存在即 no-op（幂等）
  }
}

/** 本地文件系统实现（根目录下键 → 相对路径；拒绝越出根目录） */
export class FileSystemStorage implements StorageBackend {
  private readonly root: string;

  constructor(rootDir: string) {
    this.root = path.resolve(rootDir);
  }

  private resolveKey(key: string): string {
    const full = path.resolve(this.root, ...sanitizeKeyParts(key));
    const rootPrefix = this.root.endsWith(path.sep) ? this.root : `${this.root}${path.sep}`;
    if (full !== this.root && !full.startsWith(rootPrefix)) {
      throw new ArtifactKeyError(`存储键越出存储根目录: ${key}`);
    }
    return full;
  }

  async put(key: string, content: Uint8Array): Promise<void> {
    const full = this.resolveKey(key);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content);
  }

  async get(key: string): Promise<Uint8Array> {
    const full = this.resolveKey(key);
    try {
      return await readFile(full);
    } catch (err) {
      if (isENOENT(err)) {
        throw new ArtifactNotFoundError(`存储键不存在: ${key}`);
      }
      throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      await access(this.resolveKey(key));
      return true;
    } catch {
      return false;
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.resolveKey(key), { force: true }); // force: 不存在即 no-op（幂等）
  }
}
