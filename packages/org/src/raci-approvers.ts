/**
 * RACI 角色自动推导审批人（#10）。
 *
 * 语义（MVP）：
 *  - 阶段 → 审批角色映射（requirement→产品 / architecture→架构师 / develop→技术负责人 / test→测试负责人），
 *    从团队成员（TeamMember.functionalRole：product / architect / tech-lead / test-lead）推导审批人；
 *  - 团队成员缺 functionalRole 或无人匹配该阶段角色 → 回退需求负责人 ownerId；
 *  - 未在映射中的阶段 → 不推导（approverIds 空 = 该阶段不审批，沿用既有语义）。
 *
 * 纯函数，不触碰仓储；createStageAssignment 在建 StageAssignment 时调用
 * （approverIds 未显式传则自动填）。
 */
import type { StageAssignment, TeamMember } from './types.js';

/** 内置 MVP 阶段 → RACI 审批角色 映射（可经 raciMapping 覆盖） */
export const DEFAULT_RACI_STAGE_ROLES: Readonly<Record<string, string>> = {
  requirement: 'product',
  architecture: 'architect',
  develop: 'tech-lead',
  test: 'test-lead',
};

/** RACI 推导入参 */
export interface DeriveApproversInput {
  stageId: string;
  /** 团队成员（含职能角色 functionalRole；缺字段 → 回退 ownerId） */
  members: TeamMember[];
  /** 需求负责人（兜底审批人） */
  ownerId: string;
  /** 可选自定义阶段→角色映射；缺省 DEFAULT_RACI_STAGE_ROLES */
  raciMapping?: Readonly<Record<string, string>>;
}

/** 按阶段 + 团队 + RACI 映射推导审批人（纯函数；角色匹配大小写不敏感，结果去重保序）。 */
export function deriveApprovers(input: DeriveApproversInput): string[] {
  const { stageId, members, ownerId } = input;
  const raciMapping = input.raciMapping ?? DEFAULT_RACI_STAGE_ROLES;
  const role = raciMapping[stageId];
  if (role === undefined) return []; // 无映射阶段：不自动推导审批人（= 该阶段不审批）
  const matched = members
    .filter(
      (m) =>
        m.functionalRole !== undefined &&
        m.functionalRole.toLowerCase() === role.toLowerCase(),
    )
    .map((m) => m.userId);
  if (matched.length === 0) return [ownerId]; // 缺 functionalRole / 无人匹配 → 回退需求负责人
  return [...new Set(matched)];
}

/** 建 StageAssignment 的入参：approverIds 不传则按 RACI 自动推导 */
export interface CreateStageAssignmentInput {
  id: string;
  requirementId: string;
  stageId: string;
  ownerIds: string[];
  /** 显式传则原样使用（含空数组 = 不审批）；不传则 deriveApprovers 自动推导 */
  approverIds?: string[];
  reviewRequired: boolean;
  /** 需求负责人（RACI 推导兜底） */
  ownerId: string;
  /** 团队成员（含职能角色 functionalRole） */
  members: TeamMember[];
  /** 可选自定义 RACI 映射 */
  raciMapping?: Readonly<Record<string, string>>;
}

/** 创建 StageAssignment：approverIds 未显式传时用 deriveApprovers 自动填（#10）。 */
export function createStageAssignment(input: CreateStageAssignmentInput): StageAssignment {
  const {
    id,
    requirementId,
    stageId,
    ownerIds,
    approverIds,
    reviewRequired,
    ownerId,
    members,
    raciMapping,
  } = input;
  return {
    id,
    requirementId,
    stageId,
    ownerIds: [...ownerIds],
    approverIds:
      approverIds !== undefined
        ? [...approverIds]
        : deriveApprovers({ stageId, members, ownerId, raciMapping }),
    reviewRequired,
  };
}
