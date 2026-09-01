/**
 * AuditRepository 内存实现单测（无 DB）：append/list 往返 + 升序 + projectId/stageId 过滤
 * + 记录隔离（append-only 不可变）。Postgres 实现的真实库集成测试见
 * tests/postgres-audit-repository.test.ts。
 */
import { describe, expect, it } from 'vitest';
import { InMemoryAuditRepository, type AuditRecord } from '../src/audit-repository.js';

/** 构造一条审计记录（默认 approve，字段可覆写）。 */
function record(overrides: Partial<AuditRecord> = {}): AuditRecord {
  return {
    action: 'approve',
    actor: 'u1',
    projectId: 'a-001',
    stageId: 'develop',
    requestId: 'req-001',
    decision: 'approve',
    reason: '产物确认通过',
    timestamp: '2026-01-01T00:00:01.000Z',
    ...overrides,
  };
}

describe('InMemoryAuditRepository（append-only 内存实现）', () => {
  it('append→list 往返一致（全字段保留，含可选字段）', async () => {
    const repo = new InMemoryAuditRepository();
    const r = record();
    await repo.append(r);

    const got = await repo.list({ projectId: 'a-001' });
    expect(got).toHaveLength(1);
    expect(got[0]).toEqual(r);
    expect(got[0]?.action).toBe('approve');
    expect(got[0]?.actor).toBe('u1');
    expect(got[0]?.stageId).toBe('develop');
    expect(got[0]?.requestId).toBe('req-001');
    expect(got[0]?.decision).toBe('approve');
    expect(got[0]?.reason).toBe('产物确认通过');
    expect(got[0]?.timestamp).toBe('2026-01-01T00:00:01.000Z');
  });

  it('append 幂等语义：重复 append 同一记录 → list 两条（append-only，不覆盖）', async () => {
    const repo = new InMemoryAuditRepository();
    const r = record();
    await repo.append(r);
    await repo.append(r);

    const got = await repo.list({ projectId: 'a-001' });
    expect(got).toHaveLength(2);
    expect(got[0]).toEqual(r);
    expect(got[1]).toEqual(r);
  });

  it('list 按 timestamp 升序（同时间戳保持写入序稳定）', async () => {
    const repo = new InMemoryAuditRepository();
    await repo.append(record({ action: 'stage-done', timestamp: '2026-01-01T00:00:03.000Z' }));
    await repo.append(record({ action: 'workflow-start', timestamp: '2026-01-01T00:00:01.000Z' }));
    await repo.append(record({ action: 'retry-stage', timestamp: '2026-01-01T00:00:02.000Z' }));
    // 同时间戳：按写入序（id 序语义）
    await repo.append(record({ action: 'pause', timestamp: '2026-01-01T00:00:04.000Z' }));
    await repo.append(record({ action: 'resume', timestamp: '2026-01-01T00:00:04.000Z' }));

    const got = await repo.list({ projectId: 'a-001' });
    expect(got.map((r) => r.action)).toEqual([
      'workflow-start',
      'retry-stage',
      'stage-done',
      'pause',
      'resume',
    ]);
  });

  it('projectId / stageId 过滤：多项目互不串扰，stageId 过滤精确命中', async () => {
    const repo = new InMemoryAuditRepository();
    await repo.append(record({ projectId: 'a-001', stageId: 'develop' }));
    await repo.append(record({ projectId: 'a-001', stageId: 'requirement' }));
    await repo.append(record({ projectId: 'b-002', stageId: 'develop' }));

    expect((await repo.list()).length).toBe(3); // 无过滤 = 全部
    expect((await repo.list({ projectId: 'a-001' })).length).toBe(2);
    expect((await repo.list({ projectId: 'b-002' })).length).toBe(1);
    const devOnly = await repo.list({ projectId: 'a-001', stageId: 'develop' });
    expect(devOnly).toHaveLength(1);
    expect(devOnly[0]?.stageId).toBe('develop');
  });

  it('记录隔离：append 后修改调用方 record 不影响已存记录（审计事实不可变）', async () => {
    const repo = new InMemoryAuditRepository();
    const r = record();
    await repo.append(r);

    r.reason = '被调用方篡改';
    r.timestamp = '2099-01-01T00:00:00.000Z';
    const got = await repo.list({ projectId: 'a-001' });
    expect(got[0]?.reason).toBe('产物确认通过');
    expect(got[0]?.timestamp).toBe('2026-01-01T00:00:01.000Z');
  });
});
