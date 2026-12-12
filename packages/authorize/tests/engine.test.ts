import { describe, expect, it } from 'vitest';
import { decide, canDelegate, actionMatches, conditionHolds } from '../src/engine.js';
import type { Policy, DecisionRequest, Grant } from '../src/types.js';

function req(over: Partial<DecisionRequest> = {}): DecisionRequest {
  return {
    subject: {
      userId: 'U1',
      qualifications: ['AIDO', 'space:AIDO/owner'],
      attributes: { dept: '机票' },
      ...over.subject,
    },
    action: over.action ?? 'requirement:read',
    resource: {
      type: 'requirement', id: 'R1',
      attributes: { space: 'AIDO', sensitivity: 'internal' },
      ...over.resource,
    },
    at: over.at ?? '2026-11-29T00:00:00Z',
  };
}

function policy(id: string, effect: Policy['effect'], extra: Partial<Policy> = {}): Policy {
  return {
    id, name: id, effect, actions: ['requirement:read'], resourceType: 'requirement',
    match: { type: 'attribute', expression: 'space in subject.qualifications' },
    enabled: true, ...extra,
  };
}

describe('actionMatches', () => {
  it('精确、模块级、通配', () => {
    expect(actionMatches('requirement:read', 'requirement:read')).toBe(true);
    expect(actionMatches('requirement', 'requirement:write')).toBe(true);
    expect(actionMatches('requirement:*', 'requirement:write')).toBe(true);
    expect(actionMatches('*', 'anything')).toBe(true);
    expect(actionMatches('requirement:read', 'requirement:write')).toBe(false);
  });
});

describe('decide 判定链', () => {
  it('无策略 → 默认拒绝', () => {
    expect(decide(req(), []).reason).toBe('no-allow');
  });

  it('allow 命中：属性表达式 space in qualifications', () => {
    expect(decide(req(), [policy('P1', 'allow')]).decision).toBe('allow');
  });

  it('显式 deny 一票否决', () => {
    const r = decide(req(), [policy('P1', 'allow'), policy('P2', 'deny')]);
    expect(r.decision).toBe('deny');
    expect(r.reason).toBe('explicit-deny');
    expect(r.matchedPolicyId).toBe('P2');
  });

  it('空间不在资格内 → 拒绝', () => {
    const r = decide(req({ resource: { type: 'requirement', id: 'R2', attributes: { space: 'OTHER' } } }), [policy('P1', 'allow')]);
    expect(r.reason).toBe('no-allow');
  });

  it('条件求值：sensitivity=secret 才 deny', () => {
    const p = policy('P3', 'deny', { condition: { left: '${resource.sensitivity}', op: 'eq', right: 'secret' } });
    expect(decide(req({ resource: { type: 'requirement', id: 'R1', attributes: { space: 'AIDO', sensitivity: 'secret' } } }), [p]).reason).toBe('explicit-deny');
    expect(decide(req(), [p]).reason).toBe('no-allow');
  });

  it('exact 精确资源匹配', () => {
    const p = policy('P4', 'deny', { match: { type: 'exact', expression: ['R1'] } });
    expect(decide(req(), [p]).reason).toBe('explicit-deny');
    expect(decide(req({ resource: { type: 'requirement', id: 'R9', attributes: {} } }), [p]).reason).toBe('no-allow');
  });

  it('生效时间窗口', () => {
    expect(decide(req(), [policy('P5', 'allow', { effectiveFrom: '2027-01-01T00:00:00Z' })]).reason).toBe('no-allow');
    expect(decide(req(), [policy('P6', 'allow', { effectiveTo: '2020-01-01T00:00:00Z' })]).reason).toBe('no-allow');
  });

  it('resourceType=* 与 expression=always（种子策略前置条件）', () => {
    const p = policy('P7', 'allow', {
      resourceType: '*', actions: ['*'], match: { type: 'attribute', expression: 'always' },
      condition: { left: '${subject.qualifications}', op: 'contains', right: 'global-admin' },
    });
    const withAdmin = req({ subject: { userId: 'A', qualifications: ['global-admin'] } });
    expect(decide(withAdmin, [p]).decision).toBe('allow');
    expect(decide(req(), [p]).decision).toBe('deny');
  });
});

describe('精确授权 grant', () => {
  const allowGrant: Grant = { id: 'G1', resourceId: 'R1', subjectId: 'U1', effect: 'allow' };
  const denyGrant: Grant = { id: 'G2', resourceId: 'R1', subjectId: 'U1', effect: 'deny' };

  it('grant allow 命中', () => {
    expect(decide(req(), [], { grants: [allowGrant] }).reason).toBe('grant-allow');
  });

  it('grant deny 一票否决策略 allow', () => {
    expect(decide(req(), [policy('P1', 'allow')], { grants: [denyGrant] }).reason).toBe('grant-deny');
  });

  it('grant 过期失效', () => {
    const expired = { ...allowGrant, expiresAt: '2020-01-01T00:00:00Z' };
    expect(decide(req(), [], { grants: [expired] }).reason).toBe('no-allow');
  });
});

describe('权限边界', () => {
  const boundary = { role: 'member', allowedActions: ['requirement:read'], allowedResourceTypes: ['requirement'] };

  it('天花板内放行', () => {
    expect(decide(req(), [policy('P1', 'allow')], { boundaries: [boundary], subjectRole: 'member' }).decision).toBe('allow');
  });

  it('超出天花板拒绝', () => {
    const r = decide(req({ action: 'requirement:delete' }), [policy('P1', 'allow')], { boundaries: [boundary], subjectRole: 'member' });
    expect(r.reason).toBe('boundary-exceeded');
  });
});

describe('委托三重约束 canDelegate', () => {
  const q = ['space:AIDO'];
  const call = (role: string, quals: string[], target: string, action: 'space:add-member' | 'space:change-role', granted: string) =>
    canDelegate({ delegator: { userId: 'U1', role, qualifications: quals }, targetSpace: target, action, grantedRole: granted });

  it('能力隔离：member 无委托能力', () => {
    expect(call('member', q, 'AIDO', 'space:add-member', 'member').reason).toBe('delegation-capability');
  });
  it('范围约束：目标 space 不在资格内', () => {
    expect(call('owner', q, 'OTHER', 'space:add-member', 'member').reason).toBe('delegation-scope');
  });
  it('上限：manager 不能改角色', () => {
    expect(call('manager', q, 'AIDO', 'space:change-role', 'member').reason).toBe('delegation-capacity');
  });
  it('上限：不能授予不低于自身的角色', () => {
    expect(call('owner', q, 'AIDO', 'space:add-member', 'owner').reason).toBe('delegation-capacity');
  });
  it('放行：owner 在资格内授 member', () => {
    expect(call('owner', q, 'AIDO', 'space:add-member', 'member').allowed).toBe(true);
  });
});

describe('conditionHolds', () => {
  it('占位符解析不重复拼前缀', () => {
    const c = { left: '${resource.space}', op: 'in' as const, right: '${subject.qualifications}' };
    expect(conditionHolds(c, req())).toBe(true);
  });
});
