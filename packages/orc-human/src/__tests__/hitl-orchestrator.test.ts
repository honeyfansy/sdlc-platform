/**
 * HITLOrchestratorImpl 单测：requestHumanGate（登记 + human-gate 事件）、
 * persistDecisionFeedback（拒绝信息持久化经 ArtifactStore）、纯函数委托、挂起登记簿访问。
 * 全部使用内存 mock（不起真实 Temporal / DB / Langfuse）。
 */
import { describe, expect, it } from 'vitest';
import type { ArtifactRef, HumanGateDecision, TraceEvent } from '@dlc/contracts';
import type {
  ArtifactHeadResult,
  ArtifactPutInput,
  ArtifactResolveResult,
  ArtifactStore,
  HumanGateRequest,
  Observability,
  TraceSummary,
} from '@dlc/contracts-internal';
import { HITLOrchestratorImpl } from '../index.js';

// ---------------------------------------------------------------------------
// 内存 mock（contracts-internal 接口的假实现）
// ---------------------------------------------------------------------------

class InMemoryArtifactStore implements ArtifactStore {
  puts: ArtifactPutInput[] = [];
  private readonly items = new Map<string, ArtifactRef>();
  private readonly contents = new Map<string, string>();

  async put(input: ArtifactPutInput): Promise<ArtifactRef> {
    this.puts.push(input);
    this.items.set(input.ref.artifactId, input.ref);
    this.contents.set(
      input.ref.artifactId,
      typeof input.content === 'string' ? input.content : Buffer.from(input.content).toString('utf8'),
    );
    return input.ref;
  }

  async resolve(ref: ArtifactRef): Promise<ArtifactResolveResult> {
    const content = this.contents.get(ref.artifactId);
    if (content === undefined) {
      throw new Error(`not found: ${ref.artifactId}`);
    }
    return { content, checksum: ref.checksum };
  }

  async head(ref: ArtifactRef): Promise<ArtifactHeadResult> {
    const item = this.items.get(ref.artifactId);
    return item ? { exists: true, checksum: item.checksum, version: item.version } : { exists: false };
  }

  async delete(ref: ArtifactRef): Promise<void> {
    this.items.delete(ref.artifactId);
    this.contents.delete(ref.artifactId);
  }
}

class InMemoryObservability implements Observability {
  events: TraceEvent[] = [];

  async emit(event: TraceEvent): Promise<void> {
    this.events.push(event);
  }

  async emitBatch(events: TraceEvent[]): Promise<void> {
    this.events.push(...events);
  }

  async summarize(_traceId: string): Promise<TraceSummary> {
    return { eventCounts: { stage: 0, gate: 0, humanGate: 0, toolCall: 0 } };
  }

  async flush(): Promise<void> {
    // 内存 mock：无缓冲可冲刷
  }
}

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

function makeRequest(overrides: Partial<HumanGateRequest> = {}): HumanGateRequest {
  return {
    projectId: 'p1',
    stageId: 'dev-verify',
    artifactId: 'dev-1',
    reviewerRoles: ['qa'],
    reason: 'dev→test 人工验证',
    timeoutPolicy: { after: 3600_000, action: 'escalate' },
    blocking: false,
    ...overrides,
  };
}

function makeDecision(overrides: Partial<HumanGateDecision> = {}): HumanGateDecision {
  return {
    decision: 'approve',
    reviewer: 'alice',
    comment: 'ok',
    timestamp: '2025-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeOrchestrator(opts: { clock?: () => number; idFactory?: () => string } = {}) {
  const artifactStore = new InMemoryArtifactStore();
  const observability = new InMemoryObservability();
  const impl = new HITLOrchestratorImpl({
    artifactStore,
    observability,
    clock: opts.clock,
    idFactory: opts.idFactory,
  });
  return { impl, artifactStore, observability };
}

// ---------------------------------------------------------------------------
// requestHumanGate：登记 + 发事件
// ---------------------------------------------------------------------------

describe('HITLOrchestratorImpl.requestHumanGate', () => {
  it('登记挂起请求（pendingCount=1，条目字段与请求一致）并 emit human-gate 事件', async () => {
    const { impl, observability } = makeOrchestrator({
      clock: () => 1_700_000_000_000,
      idFactory: () => 'id-1',
    });

    await impl.requestHumanGate(makeRequest());

    expect(impl.pendingCount).toBe(1);
    const entry = impl.peekPending();
    expect(entry?.request.stageId).toBe('dev-verify');
    expect(entry?.createdAt).toBe(1_700_000_000_000);
    expect(entry?.resolution).toBe('pending');

    expect(observability.events).toHaveLength(1);
    const event = observability.events[0];
    expect(event).toMatchObject({
      traceId: 'id-1',
      spanId: 'id-1',
      parentSpanId: 'id-1',
      type: 'human-gate',
      stageId: 'dev-verify',
      status: 'pending',
      channel: 'orchestration',
      timestamp: '2023-11-14T22:13:20.000Z', // 1_700_000_000_000 ms → ISO
    });
  });

  it('幂等：同 (projectId, stageId, artifactId) 重复 requestHumanGate → 不重复登记/发事件', async () => {
    const { impl, observability } = makeOrchestrator();

    await impl.requestHumanGate(makeRequest());
    await impl.requestHumanGate(makeRequest({ reason: '重复触发' }));

    expect(impl.pendingCount).toBe(1);
    expect(observability.events).toHaveLength(1);
  });

  it('不同 key 的请求各自登记并各自发事件', async () => {
    const { impl, observability } = makeOrchestrator();

    await impl.requestHumanGate(makeRequest({ stageId: 'dev-verify', artifactId: 'dev-1' }));
    await impl.requestHumanGate(makeRequest({ stageId: 'test-case-review', artifactId: 'tc-1' }));

    expect(impl.pendingCount).toBe(2);
    expect(observability.events).toHaveLength(2);
    expect(observability.events.map((e) => e.stageId)).toEqual(['dev-verify', 'test-case-review']);
  });

  it('resolvePending 标记已决（只改登记簿，不写 StageState）', async () => {
    const { impl } = makeOrchestrator();
    await impl.requestHumanGate(makeRequest());

    const resolved = impl.resolvePending('p1::dev-verify::dev-1');
    expect(resolved?.resolution).toBe('resolved');
    expect(impl.pendingCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// persistDecisionFeedback：拒绝信息持久化（F-607 反馈即数据）
// ---------------------------------------------------------------------------

describe('HITLOrchestratorImpl.persistDecisionFeedback', () => {
  it('reject → 经 ArtifactStore.put 沉淀打回反馈（含 decision/reviewer/comment/traceId）', async () => {
    const { impl, artifactStore } = makeOrchestrator();
    const request = makeRequest({ stageId: 'test-case-review', artifactId: 'tc-1', blocking: true });

    const ref = await impl.persistDecisionFeedback({
      request,
      decision: makeDecision({ decision: 'reject', reviewer: 'bob', comment: '用例不完整' }),
      traceId: 'trace-9',
    });

    expect(ref).not.toBeNull();
    expect(artifactStore.puts).toHaveLength(1);
    const put = artifactStore.puts[0];
    expect(put.ref.artifactId).toBe('tc-1__human-feedback');
    expect(put.ref.type).toBe('doc');
    expect(put.ref.producedBy).toBe('human:bob');

    const parsed = JSON.parse(put.content as string) as {
      kind: string;
      decision: string;
      reviewer: string;
      comment: string;
      traceId: string;
    };
    expect(parsed.kind).toBe('human-gate-feedback');
    expect(parsed.decision).toBe('reject');
    expect(parsed.reviewer).toBe('bob');
    expect(parsed.comment).toBe('用例不完整');
    expect(parsed.traceId).toBe('trace-9');
    // checksum = sha256(content)，幂等覆盖写依据
    expect(put.ref.checksum).toMatch(/^[a-f0-9]{64}$/);
  });

  it('request-changes → 同样持久化打回反馈', async () => {
    const { impl, artifactStore } = makeOrchestrator();
    const ref = await impl.persistDecisionFeedback({
      request: makeRequest(),
      decision: makeDecision({ decision: 'request-changes', comment: '补充边界用例' }),
      traceId: 'trace-9',
    });
    expect(ref).not.toBeNull();
    expect(artifactStore.puts).toHaveLength(1);
  });

  it('approve → 无打回反馈，不落库（返回 null）', async () => {
    const { impl, artifactStore } = makeOrchestrator();
    const ref = await impl.persistDecisionFeedback({
      request: makeRequest(),
      decision: makeDecision({ decision: 'approve' }),
      traceId: 'trace-9',
    });
    expect(ref).toBeNull();
    expect(artifactStore.puts).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 纯函数委托（类方法 = 纯函数入口，供应用层/组合根复用）
// ---------------------------------------------------------------------------

describe('HITLOrchestratorImpl 纯函数委托', () => {
  it('buildHumanGateRequest：test-case-review 默认 blocking=true；dev-verify 默认 false', () => {
    const { impl } = makeOrchestrator();
    const tcReview = impl.buildHumanGateRequest('p1', 'test-case-review', 'tc-1', { enabled: true }, 'r');
    const devVerify = impl.buildHumanGateRequest('p1', 'dev-verify', 'dev-1', { enabled: true }, 'r');

    expect(tcReview.blocking).toBe(true);
    expect(tcReview.reviewerRoles).toEqual([]);
    expect(devVerify.blocking).toBe(false);
  });

  it('interpretDecision：reject → 打回循环命令；approve → 放行命令', () => {
    const { impl } = makeOrchestrator();
    const request = makeRequest({ stageId: 'test-case-review', artifactId: 'tc-1', blocking: true });

    const rejected = impl.interpretDecision({
      request,
      decision: makeDecision({ decision: 'reject', comment: '重做' }),
      traceId: 't1',
    });
    expect(rejected.envelope.action).toBe('reject');
    expect(rejected.loopback).toBe(true);

    const approved = impl.interpretDecision({ request, decision: makeDecision(), traceId: 't1' });
    expect(approved.envelope.action).toBe('approve');
    expect(approved.loopback).toBe(false);
  });

  it('evaluateTimeout：三态 + 未到阈值 null', () => {
    const { impl } = makeOrchestrator();
    const policy = { after: 1_000, action: 'auto-pass' as const };

    expect(impl.evaluateTimeout(policy, 999)).toBeNull();
    expect(impl.evaluateTimeout(policy, 1_000)).toBe('auto-pass');
    expect(impl.evaluateTimeout({ after: 1_000, action: 'escalate' as const }, 5_000)).toBe('escalate');
    expect(impl.evaluateTimeout({ after: 1_000, action: 'auto-block' as const }, 5_000)).toBe('auto-block');
  });

  it('listPending / getPending 访问挂起登记簿', async () => {
    const { impl } = makeOrchestrator();
    await impl.requestHumanGate(makeRequest());

    expect(impl.listPending()).toHaveLength(1);
    expect(impl.getPending('p1::dev-verify::dev-1')?.resolution).toBe('pending');
    expect(impl.getPending('missing')).toBeUndefined();
  });
});
