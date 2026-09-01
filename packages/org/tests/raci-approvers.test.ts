/**
 * #10 RACI 角色自动推导审批人：deriveApprovers 纯函数 + createStageAssignment 自动填。
 * 覆盖：不同 stageId 推导不同审批人、缺字段回退 ownerId、未映射阶段不推导、
 * 自定义映射覆盖、大小写不敏感、approverIds 显式传不覆盖。
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RACI_STAGE_ROLES,
  createStageAssignment,
  deriveApprovers,
} from '../src/raci-approvers.js';
import type { TeamMember } from '../src/types.js';

function member(userId: string, functionalRole?: string): TeamMember {
  return {
    id: `m-${userId}`,
    teamId: 't1',
    userId,
    role: 'member',
    ...(functionalRole !== undefined ? { functionalRole } : {}),
  };
}

describe('deriveApprovers（#10 RACI 角色自动推导审批人）', () => {
  it('内置默认映射：requirement→product / architecture→architect / develop→tech-lead / test→test-lead', () => {
    expect(DEFAULT_RACI_STAGE_ROLES).toEqual({
      requirement: 'product',
      architecture: 'architect',
      develop: 'tech-lead',
      test: 'test-lead',
    });
  });

  it('不同 stageId 推导不同审批人', () => {
    const members = [
      member('u-pm', 'product'),
      member('u-arch', 'architect'),
      member('u-tl', 'tech-lead'),
      member('u-tester', 'test-lead'),
    ];
    expect(deriveApprovers({ stageId: 'requirement', members, ownerId: 'u-owner' })).toEqual(['u-pm']);
    expect(deriveApprovers({ stageId: 'architecture', members, ownerId: 'u-owner' })).toEqual(['u-arch']);
    expect(deriveApprovers({ stageId: 'develop', members, ownerId: 'u-owner' })).toEqual(['u-tl']);
    expect(deriveApprovers({ stageId: 'test', members, ownerId: 'u-owner' })).toEqual(['u-tester']);
  });

  it('多人匹配同一角色：全部返回（去重保序）', () => {
    const members = [member('u-a', 'product'), member('u-b', 'product'), member('u-c', 'product')];
    expect(deriveApprovers({ stageId: 'requirement', members, ownerId: 'u-owner' })).toEqual([
      'u-a',
      'u-b',
      'u-c',
    ]);
  });

  it('缺 functionalRole / 无人匹配该角色 → 回退需求负责人 ownerId', () => {
    const members = [member('u-x'), member('u-y', 'architect')];
    // 该阶段角色（product）无人标注
    expect(deriveApprovers({ stageId: 'requirement', members, ownerId: 'u-owner' })).toEqual(['u-owner']);
    // 有角色字段但无人匹配 test-lead，同样回退
    expect(deriveApprovers({ stageId: 'test', members, ownerId: 'u-owner' })).toEqual(['u-owner']);
  });

  it('未映射阶段 → 不推导（空数组 = 该阶段不审批）', () => {
    const members = [member('u-a', 'product')];
    expect(deriveApprovers({ stageId: 'prepare', members, ownerId: 'u-owner' })).toEqual([]);
    expect(deriveApprovers({ stageId: 'document', members, ownerId: 'u-owner' })).toEqual([]);
  });

  it('支持自定义 raciMapping 覆盖默认映射', () => {
    const members = [member('u-writer', 'writer')];
    expect(
      deriveApprovers({
        stageId: 'document',
        members,
        ownerId: 'u-owner',
        raciMapping: { document: 'writer' },
      }),
    ).toEqual(['u-writer']);
  });

  it('角色匹配大小写不敏感', () => {
    const members = [member('u-pm', 'Product')];
    expect(deriveApprovers({ stageId: 'requirement', members, ownerId: 'u-owner' })).toEqual(['u-pm']);
  });
});

describe('createStageAssignment（#10 approverIds 未显式传自动填）', () => {
  const members = [member('u-pm', 'product'), member('u-tl', 'tech-lead')];

  it('approverIds 未传 → 用 deriveApprovers 自动推导', () => {
    const a = createStageAssignment({
      id: 'a1',
      requirementId: 'r1',
      stageId: 'requirement',
      ownerIds: ['u-owner'],
      reviewRequired: true,
      ownerId: 'u-owner',
      members,
    });
    expect(a.approverIds).toEqual(['u-pm']);
    expect(a.stageId).toBe('requirement');
    expect(a.ownerIds).toEqual(['u-owner']);
  });

  it('approverIds 显式传（含空数组 = 不审批）→ 原样使用，不推导', () => {
    const explicit = createStageAssignment({
      id: 'a2',
      requirementId: 'r1',
      stageId: 'develop',
      ownerIds: ['u-owner'],
      approverIds: ['u-manual'],
      reviewRequired: true,
      ownerId: 'u-owner',
      members,
    });
    expect(explicit.approverIds).toEqual(['u-manual']);

    const none = createStageAssignment({
      id: 'a3',
      requirementId: 'r1',
      stageId: 'develop',
      ownerIds: ['u-owner'],
      approverIds: [],
      reviewRequired: false,
      ownerId: 'u-owner',
      members,
    });
    expect(none.approverIds).toEqual([]);
  });

  it('推导缺字段时回退 ownerId', () => {
    const a = createStageAssignment({
      id: 'a4',
      requirementId: 'r1',
      stageId: 'test',
      ownerIds: ['u-owner'],
      reviewRequired: true,
      ownerId: 'u-owner',
      members: [member('u-x')], // 无 test-lead
    });
    expect(a.approverIds).toEqual(['u-owner']);
  });
});
