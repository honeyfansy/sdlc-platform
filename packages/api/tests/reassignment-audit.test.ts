import { describe, expect, it } from 'vitest';
import { createInMemoryOrgRepository, type ReassignmentAudit } from '@dlc/org';

describe('ReassignmentAuditRepository（inmemory）', () => {
  it('save + listByRequirement + listByStage', async () => {
    const repo = createInMemoryOrgRepository();
    const rec: ReassignmentAudit = {
      id: 'a1', requirementId: 'r1', stageId: 'dev', target: 'owner',
      operatorId: 'op', fromUserId: 'old', toUserId: 'new', reason: '离职', createdAt: '2026-09-01T00:00:00.000Z',
    };
    await repo.reassignmentAudits.save(rec);
    expect(await repo.reassignmentAudits.listByRequirement('r1')).toHaveLength(1);
    expect(await repo.reassignmentAudits.listByStage('r1', 'dev')).toHaveLength(1);
    expect(await repo.reassignmentAudits.listByStage('r1', 'test')).toHaveLength(0);
  });
});
