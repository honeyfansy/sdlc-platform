/**
 * ArtifactStoreImpl 行为单测（验收标准覆盖）：
 *   - checksum 幂等（同内容不重写、变化 → 版本递增 + checksum 更新）
 *   - based_on 血缘保留 / producedBy / version / stage
 *   - resolve / head / delete
 *   - 版本递增解析（端到端 v1→v2、v1.0.0→v1.1.0）
 *   - 两个 StorageBackend 实现行为一致（describe.each 参数化：同一组用例在两个后端上运行）
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ArtifactRef } from '@dlc/contracts';
import { sha256 } from './checksum.js';
import { ArtifactChecksumError, ArtifactNotFoundError, ArtifactVersionError } from './errors.js';
import { FileSystemStorage, InMemoryStorage } from './storage.js';
import type { StorageBackend } from './storage.js';
import { ArtifactStoreImpl, deriveUri } from './store.js';

function makeRef(overrides: Partial<ArtifactRef> = {}): ArtifactRef {
  return {
    artifactId: 'req_rev',
    type: 'req-doc',
    stage: 'requirements',
    version: 'v1',
    uri: 'artifacts/proj/req_rev@v1.md',
    checksum: '', // 由 store 实算覆盖（不信任调用方）
    producedBy: 'agent-A',
    metaHeader: {
      type: 'req-doc',
      stage: 'requirements',
      generated_at: '2026-01-01T00:00:00Z',
      contractVersion: 'v1',
      based_on: { upstream: 'req@v1' },
    },
    ...overrides,
  };
}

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

describe.each(backends)('ArtifactStoreImpl（%s）', (_name, factory) => {
  let backend: StorageBackend;
  let store: ArtifactStoreImpl;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ backend, cleanup } = await factory());
    store = new ArtifactStoreImpl(backend);
  });
  afterEach(async () => {
    await cleanup();
  });

  it('首写：checksum 实算纠正调用方、version/uri/血缘/stage 保留', async () => {
    const ref = await store.put({
      ref: makeRef({ checksum: 'deadbeef' }), // 调用方传错 checksum → 被实算纠正
      content: '需求文档 v1',
    });
    expect(ref.checksum).toBe(sha256('需求文档 v1'));
    expect(ref.checksum).not.toBe('deadbeef');
    expect(ref.version).toBe('v1');
    expect(ref.uri).toBe('artifacts/proj/req_rev@v1.md');
    expect(ref.producedBy).toBe('agent-A');
    expect(ref.stage).toBe('requirements');
    expect(ref.metaHeader.based_on).toEqual({ upstream: 'req@v1' });
    expect(ref.metaHeader.type).toBe('req-doc');
  });

  it('幂等：同 artifactId 同内容不重写（版本不递增、ref 完全一致）', async () => {
    const ref1 = await store.put({ ref: makeRef(), content: '内容 v1' });
    const ref2 = await store.put({ ref: makeRef(), content: '内容 v1' });
    expect(ref2).toEqual(ref1);
    expect(ref2.version).toBe('v1');
    const res = await store.resolve(ref2);
    expect(res.content).toBe('内容 v1');
    expect(res.checksum).toBe(ref2.checksum);
  });

  it('幂等跨表示：string 与 Uint8Array 同内容互相幂等（统一 Buffer 处理）', async () => {
    const ref1 = await store.put({ ref: makeRef(), content: '内容' });
    const ref2 = await store.put({ ref: makeRef(), content: new TextEncoder().encode('内容') });
    expect(ref2).toEqual(ref1);
    expect(ref2.version).toBe('v1');
  });

  it('幂等以 artifactId 为身份：同内容但换 uri → 仍返回已存 ref', async () => {
    const ref1 = await store.put({ ref: makeRef({ uri: 'artifacts/proj/req_rev@v1.md' }), content: 'a' });
    const ref2 = await store.put({ ref: makeRef({ uri: 'artifacts/OTHER@v1.md' }), content: 'a' });
    expect(ref2).toEqual(ref1);
    expect(ref2.uri).toBe('artifacts/proj/req_rev@v1.md');
  });

  it('内容变化 → 版本递增 + checksum 更新 + uri 版本化重写（@v1→@v2），旧版本内容保留', async () => {
    const ref1 = await store.put({ ref: makeRef(), content: '内容 v1' });
    const ref2 = await store.put({ ref: makeRef(), content: '内容 v2' });
    expect(ref2.version).toBe('v2');
    expect(ref2.checksum).toBe(sha256('内容 v2'));
    expect(ref2.checksum).not.toBe(ref1.checksum);
    expect(ref2.uri).toBe('artifacts/proj/req_rev@v2.md');
    // 不可变版本化：v1 键仍可解析（旧 ref 血缘/审计可用）
    const old = await store.resolve(ref1);
    expect(old.content).toBe('内容 v1');
    expect(old.checksum).toBe(ref1.checksum);
  });

  it('内容变化链：v1→v2→v3', async () => {
    const r1 = await store.put({ ref: makeRef(), content: 'a' });
    const r2 = await store.put({ ref: makeRef(), content: 'b' });
    const r3 = await store.put({ ref: makeRef(), content: 'c' });
    expect([r1.version, r2.version, r3.version]).toEqual(['v1', 'v2', 'v3']);
    expect(r3.uri).toBe('artifacts/proj/req_rev@v3.md');
  });

  it('semver 版本递增端到端：v1.0.0 → v1.1.0', async () => {
    await store.put({
      ref: makeRef({ version: 'v1.0.0', uri: 'artifacts/proj/req@v1.0.0.md' }),
      content: 'a',
    });
    const r2 = await store.put({
      ref: makeRef({ version: 'v1.0.0', uri: 'artifacts/proj/req@v1.0.0.md' }),
      content: 'b',
    });
    expect(r2.version).toBe('v1.1.0');
    expect(r2.uri).toBe('artifacts/proj/req@v1.1.0.md');
    expect(r2.checksum).toBe(sha256('b'));
  });

  it('占位符 uri：@{version} 首写填充为具体版本、递增时重写', async () => {
    const r1 = await store.put({ ref: makeRef({ uri: 'artifacts/proj/req@{version}.md' }), content: 'a' });
    expect(r1.uri).toBe('artifacts/proj/req@v1.md');
    const r2 = await store.put({ ref: makeRef({ uri: 'artifacts/proj/req@{version}.md' }), content: 'b' });
    expect(r2.version).toBe('v2');
    expect(r2.uri).toBe('artifacts/proj/req@v2.md');
  });

  it('非版本化 uri 退化：首写原样，递增时追加 @版本 后缀', async () => {
    const r1 = await store.put({ ref: makeRef({ uri: 'artifacts/req_rev' }), content: 'a' });
    expect(r1.uri).toBe('artifacts/req_rev');
    const r2 = await store.put({ ref: makeRef({ uri: 'artifacts/req_rev' }), content: 'b' });
    expect(r2.uri).toBe('artifacts/req_rev@v2');
  });

  it('based_on 血缘保留：幂等重放不丢 based_on', async () => {
    const r1 = await store.put({ ref: makeRef(), content: 'a' });
    const r2 = await store.put({ ref: makeRef(), content: 'a' });
    expect(r2.metaHeader.based_on).toEqual({ upstream: 'req@v1' });
    expect(r2.metaHeader).toEqual(r1.metaHeader);
  });

  it('based_on 血缘保留：内容变化时调用方覆盖/追加，未提供则沿用已存血缘', async () => {
    await store.put({ ref: makeRef(), content: 'a' });
    const r2 = await store.put({
      ref: makeRef({
        metaHeader: {
          ...makeRef().metaHeader,
          generated_at: '2026-02-02T00:00:00Z',
          based_on: { upstream: 'req@v2', arch_rev: 'arch@v1' },
        },
      }),
      content: 'b',
    });
    expect(r2.metaHeader.based_on).toEqual({ upstream: 'req@v2', arch_rev: 'arch@v1' });
    expect(r2.metaHeader.generated_at).toBe('2026-02-02T00:00:00Z'); // 调用方覆盖
    // 未提供基于（空对象）→ 沿用已存血缘
    const r3 = await store.put({
      ref: makeRef({ metaHeader: { ...makeRef().metaHeader, based_on: {} } }),
      content: 'c',
    });
    expect(r3.metaHeader.based_on).toEqual({ upstream: 'req@v2', arch_rev: 'arch@v1' });
  });

  it('producedBy：变化时未提供则沿用，提供则更新为最新生产者', async () => {
    await store.put({ ref: makeRef({ producedBy: 'agent-A' }), content: 'a' });
    const r2 = await store.put({ ref: makeRef({ producedBy: undefined }), content: 'b' });
    expect(r2.producedBy).toBe('agent-A');
    const r3 = await store.put({ ref: makeRef({ producedBy: 'agent-B' }), content: 'c' });
    expect(r3.producedBy).toBe('agent-B');
    expect(r3.version).toBe('v3');
  });

  it('head：返回最新记录的 exists/checksum/version；未知产物 exists:false', async () => {
    const r1 = await store.put({ ref: makeRef(), content: 'a' });
    const r2 = await store.put({ ref: makeRef(), content: 'b' });
    expect(await store.head(makeRef())).toEqual({ exists: true, checksum: r2.checksum, version: 'v2' });
    // 用旧版本 ref 查 head 也返回最新版本
    expect(await store.head(r1)).toEqual({ exists: true, checksum: r2.checksum, version: 'v2' });
    expect(await store.head(makeRef({ artifactId: 'unknown_artifact' }))).toEqual({ exists: false });
  });

  it('resolve：返回内容 + checksum', async () => {
    const ref = await store.put({ ref: makeRef(), content: '内容 v1' });
    const res = await store.resolve(ref);
    expect(res.content).toBe('内容 v1');
    expect(res.checksum).toBe(sha256('内容 v1'));
    expect(res.checksum).toBe(ref.checksum);
  });

  it('resolve 缺失键 → ArtifactNotFoundError', async () => {
    await expect(store.resolve(makeRef({ uri: 'artifacts/nope@v1.md' }))).rejects.toThrow(
      ArtifactNotFoundError,
    );
  });

  it('resolve 内容被篡改（与 ref.checksum 不一致）→ ArtifactChecksumError', async () => {
    const ref = await store.put({ ref: makeRef(), content: 'a' });
    await backend.put(ref.uri, new TextEncoder().encode('tampered'));
    await expect(store.resolve(ref)).rejects.toThrow(ArtifactChecksumError);
  });

  it('delete：移除记录与内容键；重复 delete 幂等', async () => {
    const ref = await store.put({ ref: makeRef(), content: 'a' });
    await store.delete(makeRef());
    expect(await store.head(makeRef())).toEqual({ exists: false });
    await expect(store.resolve(ref)).rejects.toThrow(ArtifactNotFoundError);
    await expect(store.delete(makeRef())).resolves.toBeUndefined(); // 幂等
  });

  it('put 校验：非法版本/空 artifactId 抛 ArtifactVersionError', async () => {
    await expect(
      store.put({ ref: makeRef({ version: 'draft' }), content: 'x' }),
    ).rejects.toThrow(ArtifactVersionError);
    await expect(
      store.put({ ref: makeRef({ artifactId: '' }), content: 'x' }),
    ).rejects.toThrow(ArtifactVersionError);
  });

  it('二进制内容：字节 checksum 稳定、同字节幂等；resolve 按 UTF-8 解码（接缝限制）', async () => {
    const bytes = new Uint8Array([0x00, 0x01, 0xfe, 0xff, 0x61, 0x62]);
    const ref1 = await store.put({ ref: makeRef(), content: bytes });
    const ref2 = await store.put({ ref: makeRef(), content: bytes });
    expect(ref2).toEqual(ref1);
    expect(ref1.checksum).toBe(sha256(bytes));
    const res = await store.resolve(ref1);
    expect(res.checksum).toBe(sha256(bytes));
    expect(typeof res.content).toBe('string');
  });
});

describe('deriveUri（uri 版本派生规则）', () => {
  it('占位符替换', () => {
    expect(deriveUri('a/req@{version}.md', 'v1', 'v2')).toBe('a/req@v2.md');
  });
  it('字面量版本重写（@v1→@v2、@v1.0.0→@v1.1.0；@v1 不误匹配 @v10）', () => {
    expect(deriveUri('a/req@v1.md', 'v1', 'v2')).toBe('a/req@v2.md');
    expect(deriveUri('a/req@v1.0.0.md', 'v1.0.0', 'v1.1.0')).toBe('a/req@v1.1.0.md');
    expect(deriveUri('a/req@v10.md', 'v1', 'v2')).toBe('a/req@v10.md@v2');
  });
  it('非版本化键追加版本后缀', () => {
    expect(deriveUri('a/req', 'v1', 'v2')).toBe('a/req@v2');
  });
});
