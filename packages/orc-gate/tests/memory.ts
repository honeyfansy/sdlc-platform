/**
 * 测试基础设施：内存 mock（实现 contracts-internal 接口）+ 产物/输入构造器。
 * 不 import 其他 orc-* 包、不起真实 LLM/DB（单测约定）。
 */

import { createHash } from 'node:crypto';
import type {
  ArtifactHeadResult,
  ArtifactPutInput,
  ArtifactRef,
  ArtifactResolveResult,
  ArtifactStore,
  GateChainInput,
  Observability,
} from '@dlc/contracts-internal';
import type { GateConfig, MetaHeader, StageConfig, TraceEvent } from '@dlc/contracts';

/** sha256('test') —— 合法 64 位 hex checksum */
export const SHA256_HEX = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';

export function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/** 内存 ArtifactStore：key=artifactId，checksum 一致幂等不重写，变化版本+1 */
export class MemoryArtifactStore implements ArtifactStore {
  readonly store = new Map<string, { ref: ArtifactRef; content: string; checksum: string }>();

  async put(input: ArtifactPutInput): Promise<ArtifactRef> {
    const key = input.ref.artifactId;
    const content = typeof input.content === 'string' ? input.content : Buffer.from(input.content).toString('utf8');
    const checksum = sha256Hex(content);
    const existing = this.store.get(key);
    if (existing && existing.checksum === checksum) {
      return { ...existing.ref };
    }
    const version = existing ? bumpVersion(existing.ref.version) : input.ref.version;
    const ref: ArtifactRef = { ...input.ref, checksum, version };
    this.store.set(key, { ref, content, checksum });
    return ref;
  }

  async resolve(ref: ArtifactRef): Promise<ArtifactResolveResult> {
    const e = this.store.get(ref.artifactId);
    if (!e) throw new Error(`MemoryArtifactStore: missing ${ref.artifactId}`);
    return { content: e.content, checksum: e.checksum };
  }

  async head(ref: ArtifactRef): Promise<ArtifactHeadResult> {
    const e = this.store.get(ref.artifactId);
    return e ? { exists: true, checksum: e.checksum, version: e.ref.version } : { exists: false };
  }

  async delete(ref: ArtifactRef): Promise<void> {
    this.store.delete(ref.artifactId);
  }

  /** 测试辅助：按 artifactId 取内容（evidence 断言用） */
  getContent(artifactId: string): string | undefined {
    return this.store.get(artifactId)?.content;
  }
}

function bumpVersion(v: string): string {
  const m = /^v(\d+)$/.exec(v);
  return m ? `v${Number(m[1]) + 1}` : v;
}

/** 内存 Observability：gate 事件落数组，异步旁路不阻塞 */
export class MemoryObservability implements Observability {
  readonly events: TraceEvent[] = [];

  async emit(event: TraceEvent): Promise<void> {
    this.events.push(event);
  }

  async emitBatch(events: TraceEvent[]): Promise<void> {
    this.events.push(...events);
  }

  async summarize(traceId: string) {
    const evts = this.events.filter((e) => e.traceId === traceId);
    return {
      eventCounts: {
        stage: 0,
        gate: evts.filter((e) => e.type === 'gate').length,
        humanGate: 0,
        toolCall: 0,
      },
      traceStoreRef: undefined,
    };
  }

  async flush(): Promise<void> {}
}

/** 产物构造器：合法默认值 + 覆盖项 */
export function makeArtifact(
  overrides: Partial<ArtifactRef> = {},
  metaOverrides: Partial<MetaHeader> = {},
): ArtifactRef {
  return {
    artifactId: 'art-0001',
    type: 'test-case',
    stage: 'test-case',
    version: 'v1',
    uri: 'file:///artifacts/art-0001.json',
    checksum: SHA256_HEX,
    metaHeader: {
      type: 'test-case',
      stage: 'test-case',
      generated_at: '2026-08-29T10:00:00Z',
      contractVersion: '1.0.0',
      based_on: { requirement: 'REQ-001', architecture: 'ADR-003' },
      ...metaOverrides,
    },
    ...overrides,
  };
}

/** StageConfig 构造器（gates 数组） */
export function makeStageConfig(gates: GateConfig[] = []): StageConfig {
  return { templateRef: { id: 'flow-p1', version: 'v1.0.0' }, gates };
}

/** GateChainInput 构造器（test-case 阶段默认） */
export function makeChainInput(overrides: Partial<GateChainInput> = {}): GateChainInput {
  const projectId = 'proj-p1';
  const stageId = 'test-case';
  const traceId = 'trace-1';
  return {
    projectId,
    stageId,
    stageConfig: makeStageConfig(),
    stageContext: { projectId, stageId, stageInputs: [], traceId },
    artifacts: [makeArtifact()],
    traceId,
    ...overrides,
  };
}
