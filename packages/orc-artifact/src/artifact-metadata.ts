/**
 * M-ORC-04 产物契约库 — 元数据仓储抽象（ArtifactRef 注册表）。
 *
 * 职责：ArtifactRef **元数据**（uri/checksum/血缘/版本）的读写删，键 = artifactId（最新记录）。
 * 与 StorageBackend 分离（Claim Check）：内容走存储后端，本仓储只存引用。
 *
 * 两个实现（行为一致，REPORT.md 记录）：
 *   - InMemoryArtifactMetadataStore —— 进程内 Map（单测/单进程默认，原 ArtifactStoreImpl.registry 语义）
 *   - PostgresArtifactMetadataStore —— artifact_meta 表持久化（重启不丢，真实 DB 接线第二步）
 *
 * 依赖边界（AT-1）：仅 import @dlc/contracts（type）+ 包内相对路径。
 */
import type { ArtifactRef } from '@dlc/contracts';

/** 元数据仓储：artifactId → 最新已提交 ArtifactRef（get 返回最新记录，同 ArtifactStore.head 语义） */
export interface ArtifactMetadataStore {
  /** 取指定 artifactId 的最新记录；不存在返回 undefined */
  get(artifactId: string): Promise<ArtifactRef | undefined>;
  /** 写入（覆盖）指定 artifactId 的最新记录 */
  set(artifactId: string, ref: ArtifactRef): Promise<void>;
  /** 删除指定 artifactId 的记录；不存在时静默成功（幂等） */
  delete(artifactId: string): Promise<void>;
}

/** 进程内 Map 实现（默认/单测用；行为即原 ArtifactStoreImpl.registry 语义） */
export class InMemoryArtifactMetadataStore implements ArtifactMetadataStore {
  private readonly registry = new Map<string, ArtifactRef>();

  async get(artifactId: string): Promise<ArtifactRef | undefined> {
    return this.registry.get(artifactId);
  }

  async set(artifactId: string, ref: ArtifactRef): Promise<void> {
    this.registry.set(artifactId, ref);
  }

  async delete(artifactId: string): Promise<void> {
    this.registry.delete(artifactId); // 不存在即 no-op（幂等）
  }
}
