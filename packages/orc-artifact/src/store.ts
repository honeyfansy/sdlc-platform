/**
 * M-ORC-04 产物契约库 — ArtifactStore 实现（存）。
 *
 * 语义（契约#2 + PD-04 落地，REPORT.md 有完整记录）：
 *   - Claim Check：内容经 StorageBackend 落外部存储，元数据只存 ArtifactRef（uri/checksum/血缘）。
 *   - 幂等覆盖写（活动级 at-least-once 配套）：put() 实时计算 sha256，
 *       同 artifactId 且内容 checksum 一致 → 幂等不重写（返回已存 ref）；
 *       内容变化 → 版本递增（v1→v2）并更新 checksum。
 *   - 不可变版本化：版本递增写**新键**（uri 派生规则见 deriveUri），旧版本内容保留（血缘/审计可解析）。
 *   - 血缘元数据：based_on / producedBy / version / stage 在版本递增时保留（调用方覆盖优先）。
 *
 * 元数据仓储（DB 接线第二步）：构造注入 ArtifactMetadataStore（缺省 InMemoryArtifactMetadataStore，
 * 向后兼容；注入 PostgresArtifactMetadataStore 即持久化，重启不丢）。内容仍走 StorageBackend。
 *
 * 已知限制（MVP，见 REPORT.md）：
 *   - 并发写同一 artifactId 无锁（Temporal 活动级串行 / 集成阶段 DB 租约）。
 *   - 删除只移除当前版本内容键，历史版本键成为孤儿（Phase6 对账 job 属主 M-ORC-04）。
 */
import type { ArtifactRef } from '@dlc/contracts';
import type {
  ArtifactHeadResult,
  ArtifactPutInput,
  ArtifactResolveResult,
  ArtifactStore,
} from '@dlc/contracts-internal';
import { InMemoryArtifactMetadataStore, type ArtifactMetadataStore } from './artifact-metadata.js';
import { sha256, toBuffer } from './checksum.js';
import { ArtifactChecksumError, ArtifactVersionError } from './errors.js';
import type { StorageBackend } from './storage.js';
import { incrementVersion, isSupportedVersion } from './version.js';

/** uri 版本占位符：调用方可用 `.../artifactId@{version}.ext` 声明存储位置模板 */
const VERSION_PLACEHOLDER = '@{version}';

/** 把版本占位符 `@{version}` 替换为具体版本（含 @ 前缀，如 → `@v2`） */
function replaceVersionPlaceholder(uri: string, version: string): string {
  return uri.split(VERSION_PLACEHOLDER).join(`@${version}`);
}

/** 把版本占位符填充为具体版本（首写时使用，保证返回的 ref.uri 可直接解析） */
function fillVersionPlaceholder(uri: string, version: string): string {
  return replaceVersionPlaceholder(uri, version);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 版本递增时的 uri 派生规则（不可变版本化：新版本写新键，旧版本内容保留）：
 *   1. uri 含 `@{version}` 占位符 → 全部替换为 newVersion；
 *   2. uri 含 `@<oldVersion>` 字面量（@ 后紧跟完整旧版本串，后继字符不得为数字，
 *      避免 `@v1` 误匹配 `@v10`）→ 替换为 `@<newVersion>`；
 *      —— 覆盖路径规范 `artifacts/{projectId}/{stageId}/{artifactId}@{version}.{ext}`（PD-S1）
 *   3. 都不含（调用方给了非版本化键）→ 追加 `@{newVersion}` 后缀（退化但仍保持版本化不可变）。
 */
export function deriveUri(currentUri: string, oldVersion: string, newVersion: string): string {
  if (currentUri.includes(VERSION_PLACEHOLDER)) {
    return replaceVersionPlaceholder(currentUri, newVersion);
  }
  const token = `@${escapeRegExp(oldVersion)}`;
  const re = new RegExp(`${token}(?![0-9])`);
  if (re.test(currentUri)) {
    return currentUri.replace(re, `@${newVersion}`);
  }
  // 3) 非版本化键 → 追加 `@{newVersion}` 后缀（退化但仍保持版本化不可变）
  return `${currentUri}@${newVersion}`;
}

export class ArtifactStoreImpl implements ArtifactStore {
  /** artifactId → 最新已提交 ArtifactRef（元数据仓储：缺省进程内 Map；可注入 Postgres 持久化） */
  private readonly metadata: ArtifactMetadataStore;

  constructor(
    private readonly storage: StorageBackend,
    metadata?: ArtifactMetadataStore,
  ) {
    this.metadata = metadata ?? new InMemoryArtifactMetadataStore();
  }

  async put(input: ArtifactPutInput): Promise<ArtifactRef> {
    const { ref, content } = input;
    if (!ref.artifactId) {
      throw new ArtifactVersionError('put 要求 artifactId 非空');
    }
    if (!isSupportedVersion(ref.version)) {
      throw new ArtifactVersionError(
        `不支持的版本格式: "${ref.version}"（支持 vN 或 vM.N[.P…]，如 v1 / v1.0.0）`,
      );
    }
    const checksum = sha256(content);

    const stored = await this.metadata.get(ref.artifactId);
    // 幂等（活动级 at-least-once 重放）：同 artifactId 且内容一致 → 不重写，返回已存 ref
    if (stored !== undefined && stored.checksum === checksum) {
      return stored;
    }

    if (stored !== undefined) {
      // 内容变化 → 版本递增 + 新键（不可变版本化），血缘/生产者保留（调用方覆盖优先）
      const version = incrementVersion(stored.version);
      const uri = deriveUri(stored.uri, stored.version, version);
      const next: ArtifactRef = {
        ...ref,
        version,
        checksum,
        uri,
        producedBy: ref.producedBy ?? stored.producedBy,
        metaHeader: {
          ...stored.metaHeader,
          ...ref.metaHeader,
          based_on: { ...stored.metaHeader.based_on, ...(ref.metaHeader.based_on ?? {}) },
        },
      };
      await this.storage.put(uri, toBuffer(content));
      await this.metadata.set(ref.artifactId, next);
      return next;
    }

    // 首写：采纳调用方 version/uri（uri 含占位符则填充为具体版本），checksum 以实算为准
    const first: ArtifactRef = {
      ...ref,
      checksum,
      uri: fillVersionPlaceholder(ref.uri, ref.version),
    };
    await this.storage.put(first.uri, toBuffer(content));
    await this.metadata.set(ref.artifactId, first);
    return first;
  }

  async resolve(ref: ArtifactRef): Promise<ArtifactResolveResult> {
    const raw = await this.storage.get(ref.uri); // 键不存在 → ArtifactNotFoundError
    const checksum = sha256(raw);
    if (ref.checksum && ref.checksum !== checksum) {
      throw new ArtifactChecksumError(
        `产物内容与引用 checksum 不一致（损坏/篡改/陈旧引用）: artifactId=${ref.artifactId} uri=${ref.uri}`,
      );
    }
    // TODO(seams): ArtifactResolveResult.content 接缝定义为 string，二进制产物按 UTF-8 解码（有损）；
    // 若需无损字节往返，接缝应改为 `string | Uint8Array`（集成阶段主 agent 裁决，REPORT.md 已记录）。
    return { content: Buffer.from(raw).toString('utf8'), checksum };
  }

  /** head 以 artifactId 定位，返回该产物的**最新**记录（exists/checksum/version）；只查元数据，不触后端 */
  async head(ref: ArtifactRef): Promise<ArtifactHeadResult> {
    const stored = await this.metadata.get(ref.artifactId);
    if (stored === undefined) {
      return { exists: false };
    }
    return { exists: true, checksum: stored.checksum, version: stored.version };
  }

  /** delete 以 artifactId 定位，删除最新记录并移除其内容键；不存在则静默成功（幂等） */
  async delete(ref: ArtifactRef): Promise<void> {
    const stored = await this.metadata.get(ref.artifactId);
    if (stored === undefined) {
      return;
    }
    await this.storage.delete(stored.uri);
    await this.metadata.delete(ref.artifactId);
  }
}
