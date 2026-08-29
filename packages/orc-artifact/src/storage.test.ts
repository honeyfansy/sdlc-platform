/**
 * StorageBackend 两个实现（InMemory / FileSystem）行为一致性单测。
 * 参数化运行：同一组用例在两个后端上跑，结果必须一致（验收标准：两个实现行为一致）。
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ArtifactKeyError, ArtifactNotFoundError } from './errors.js';
import { FileSystemStorage, InMemoryStorage, sanitizeKeyParts } from './storage.js';
import type { StorageBackend } from './storage.js';

type BackendFactory = () => Promise<{ backend: StorageBackend; cleanup: () => Promise<void> }>;

const backends: Array<[string, BackendFactory]> = [
  ['InMemoryStorage', async () => ({ backend: new InMemoryStorage(), cleanup: async () => {} })],
  [
    'FileSystemStorage',
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'orc-artifact-'));
      return {
        backend: new FileSystemStorage(dir),
        cleanup: () => rm(dir, { recursive: true, force: true }),
      };
    },
  ],
];

describe.each(backends)('StorageBackend: %s', (_name, factory) => {
  let backend: StorageBackend;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ backend, cleanup } = await factory());
  });
  afterEach(async () => {
    await cleanup();
  });

  it('put/get 字节往返（含嵌套键）', async () => {
    const content = new TextEncoder().encode('产物内容 alpha');
    await backend.put('artifacts/proj/req@v1.md', content);
    const got = await backend.get('artifacts/proj/req@v1.md');
    expect(Buffer.from(got).toString('utf8')).toBe('产物内容 alpha');
    expect(new Uint8Array(got)).toEqual(content);
  });

  it('同键覆盖写（put 两次取后者）', async () => {
    await backend.put('k', new TextEncoder().encode('first'));
    await backend.put('k', new TextEncoder().encode('second'));
    expect(Buffer.from(await backend.get('k')).toString('utf8')).toBe('second');
  });

  it('exists 反映键是否存在', async () => {
    expect(await backend.exists('nope')).toBe(false);
    await backend.put('nope', new TextEncoder().encode('x'));
    expect(await backend.exists('nope')).toBe(true);
  });

  it('get 缺失键抛 ArtifactNotFoundError', async () => {
    await expect(backend.get('missing')).rejects.toThrow(ArtifactNotFoundError);
  });

  it('delete 后 exists=false 且 get 抛 NotFound；重复 delete 幂等不抛', async () => {
    await backend.put('del', new TextEncoder().encode('x'));
    await backend.delete('del');
    expect(await backend.exists('del')).toBe(false);
    await expect(backend.get('del')).rejects.toThrow(ArtifactNotFoundError);
    await expect(backend.delete('del')).resolves.toBeUndefined(); // 幂等
  });

  it('非法键抛 ArtifactKeyError（空/绝对路径/路径穿越/空段）', async () => {
    for (const bad of ['', '..', '../x', '/abs', 'C:\\abs', 'a/../b', 'a//b', 'a/', '.', 'a/./b']) {
      await expect(backend.put(bad, new TextEncoder().encode('x')), bad).rejects.toThrow(
        ArtifactKeyError,
      );
      await expect(backend.get(bad), bad).rejects.toThrow(ArtifactKeyError);
    }
  });
});

describe('sanitizeKeyParts', () => {
  it('拆分嵌套键并拒绝穿越段', () => {
    expect(sanitizeKeyParts('artifacts/proj/req@v1.md')).toEqual([
      'artifacts',
      'proj',
      'req@v1.md',
    ]);
    expect(() => sanitizeKeyParts('../etc/passwd')).toThrow(ArtifactKeyError);
    expect(() => sanitizeKeyParts('/etc/passwd')).toThrow(ArtifactKeyError);
    expect(() => sanitizeKeyParts('')).toThrow(ArtifactKeyError);
  });
});

describe('FileSystemStorage 专属（落盘验证）', () => {
  it('内容写到根目录下期望的相对路径（含父目录创建）', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'orc-artifact-'));
    try {
      const fsb = new FileSystemStorage(dir);
      await fsb.put('a/b/c@v1.txt', new TextEncoder().encode('hello'));
      const onDisk = await readFile(path.join(dir, 'a', 'b', 'c@v1.txt'));
      expect(onDisk.toString('utf8')).toBe('hello');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('键越出根目录被拒绝（resolveKey 兜底）', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'orc-artifact-'));
    try {
      const fsb = new FileSystemStorage(dir);
      await expect(fsb.put('..', new TextEncoder().encode('x'))).rejects.toThrow(ArtifactKeyError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
