/**
 * @dlc/api — 身份源快照适配（#5）。
 *
 * 职责：把外部 IM 已拉取的部门/用户数据，投影到新模型 space/membership/identity_link，
 * 并用 @dlc/identity-connector 的 diff 检测组织变更：
 *   - 确定性变化（换名/成员增减/新部门）直接应用
 *   - 歧义变化（stable id 消失）生成 change_request 转人工
 *
 * 与现有 dingtalk-sync.ts 的 Team/TeamMember 写入并行，互不影响（向后兼容）。
 * 本模块只依赖 org 仓储 + connector 纯函数，不发网络请求。
 */
import type { OrgRepository, IdentityProvider } from '@dlc/org';
import {
  diffSnapshots, classifyDiff,
  type OrgSnapshot, type OrgNodeSnapshot, type DeterministicAction, type ChangeRequestDraft,
} from '@dlc/identity-connector';

export interface IdentitySyncInput {
  provider: string;
  nodes: Array<{
    sourceRef: string;
    name: string;
    parentRef?: string;
    memberRefs: string[];
  }>;
  /** 外部身份 id → 内部 userId（用户已由上游 upsert） */
  users: Array<{ externalId: string; userId: string }>;
}

export interface IdentitySyncStats {
  linkedIdentities: number;
  createdSpaces: number;
  renamedSpaces: number;
  addedMembers: number;
  removedMembers: number;
  changeRequests: number;
}

function uuid(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
function now(): string {
  return new Date().toISOString();
}

/**
 * 把当前新模型状态读成快照（before）：
 *   space(type=org, sourceRef 非空) + hr_sync membership，
 *   成员用外部身份 id（与 connector 的 memberRefs 语义一致）。
 */
async function readCurrentSnapshot(
  org: OrgRepository,
  provider: string,
): Promise<{ snapshot: OrgSnapshot; spaceIdByRef: Map<string, string>; externalByUser: Map<string, string> }> {
  const spaces = (await org.spaces.list({ type: 'org' })).filter((s) => s.sourceRef !== undefined);
  const spaceIdByRef = new Map(spaces.map((s) => [s.sourceRef as string, s.id]));

  const externalByUser = new Map<string, string>();
  for (const space of spaces) {
    const members = await org.memberships.listBySpace(space.id, 'hr_sync');
    for (const m of members) {
      if (externalByUser.has(m.userId)) continue;
      for (const link of await org.identityLinks.listByUser(m.userId)) {
        if (link.provider === provider) {
          externalByUser.set(m.userId, link.externalId);
          break;
        }
      }
    }
  }

  const nodes: OrgNodeSnapshot[] = [];
  for (const space of spaces) {
    const members = await org.memberships.listBySpace(space.id, 'hr_sync');
    const memberRefs = members
      .map((m) => externalByUser.get(m.userId))
      .filter((x): x is string => x !== undefined);
    nodes.push({ sourceRef: space.sourceRef as string, name: space.name, memberRefs });
  }

  return {
    snapshot: { provider, capturedAt: now(), nodes },
    spaceIdByRef,
    externalByUser,
  };
}

/**
 * 执行一次快照投影同步（幂等）。
 * @param org 组织仓储
 * @param input 已拉取的外部数据（不负责网络）
 */
export async function syncIdentitySnapshot(
  org: OrgRepository,
  input: IdentitySyncInput,
): Promise<IdentitySyncStats> {
  const stats: IdentitySyncStats = {
    linkedIdentities: 0, createdSpaces: 0, renamedSpaces: 0,
    addedMembers: 0, removedMembers: 0, changeRequests: 0,
  };

  // 1. upsert identity_link（幂等锚点 provider+externalId）
  const userByExternal = new Map<string, string>();
  for (const u of input.users) {
    userByExternal.set(u.externalId, u.userId);
    const provider = input.provider as IdentityProvider;
    const existing = await org.identityLinks.getByExternal(provider, u.externalId);
    if (existing === undefined) {
      await org.identityLinks.save({
        id: uuid(), userId: u.userId, provider,
        externalId: u.externalId, createdAt: now(), updatedAt: now(),
      });
      stats.linkedIdentities += 1;
    }
  }

  // 2. 读 before 快照 + after 快照
  const { snapshot: before, spaceIdByRef, externalByUser } = await readCurrentSnapshot(org, input.provider);
  const after: OrgSnapshot = {
    provider: input.provider,
    capturedAt: now(),
    nodes: input.nodes.map((n) => ({
      sourceRef: n.sourceRef,
      name: n.name,
      ...(n.parentRef !== undefined ? { parentRef: n.parentRef } : {}),
      memberRefs: n.memberRefs,
    })),
  };

  // 3. diff + 分类（业务数据归属暂未接 spaceRef，affectedData 传空；变更单会提示待确认）
  const plan = classifyDiff(diffSnapshots(before, after), after, {});

  // 4. 应用确定性动作
  for (const action of plan.deterministic) {
    await applyAction(org, action, input.provider, spaceIdByRef, userByExternal, stats);
  }

  // 5. 生成变更单（去重：同 provider + 相同消失 space 的 pending 单已存在则跳过）
  for (const draft of plan.changeRequests) {
    if (await hasPendingChange(org, input.provider, draft)) continue;
    await org.changeRequests.save({
      id: uuid(),
      kind: draft.kind,
      provider: input.provider,
      sourceRef: draft.sourceRef,
      disappearedSpaceIds: draft.disappearedRefs,
      ...(draft.memberMoves.length > 0 ? { memberMoves: draft.memberMoves } : {}),
      ...(draft.affectedData.length > 0 ? { affectedData: draft.affectedData } : {}),
      status: 'pending',
      createdAt: now(),
    });
    stats.changeRequests += 1;
  }

  return stats;
}

async function applyAction(
  org: OrgRepository,
  action: DeterministicAction,
  provider: string,
  spaceIdByRef: Map<string, string>,
  userByExternal: Map<string, string>,
  stats: IdentitySyncStats,
): Promise<void> {
  switch (action.type) {
    case 'create-space': {
      const space = {
        id: uuid(), name: action.name, type: 'org' as const,
        sourceRef: action.sourceRef, status: 'active' as const,
        createdAt: now(), updatedAt: now(),
      };
      await org.spaces.save(space);
      spaceIdByRef.set(action.sourceRef, space.id);
      stats.createdSpaces += 1;
      break;
    }
    case 'rename-space': {
      const id = spaceIdByRef.get(action.sourceRef);
      if (id === undefined) break;
      const space = await org.spaces.get(id);
      if (space === undefined) break;
      await org.spaces.save({ ...space, name: action.name, updatedAt: now() });
      stats.renamedSpaces += 1;
      break;
    }
    case 'add-member': {
      const spaceId = spaceIdByRef.get(action.sourceRef);
      const userId = userByExternal.get(action.memberRef);
      if (spaceId === undefined || userId === undefined) break;
      const existing = await org.memberships.find(userId, spaceId, 'hr_sync');
      if (existing !== undefined) break;
      await org.memberships.save({
        id: uuid(), userId, spaceId, role: 'member', source: 'hr_sync',
        createdAt: now(), updatedAt: now(),
      });
      stats.addedMembers += 1;
      break;
    }
    case 'remove-member': {
      const spaceId = spaceIdByRef.get(action.sourceRef);
      const userId = userByExternal.get(action.memberRef)
        ?? (await org.identityLinks.getByExternal(provider as 'dingtalk', action.memberRef))?.userId;
      if (spaceId === undefined || userId === undefined) break;
      await org.memberships.removeByKey(userId, spaceId, 'hr_sync');
      stats.removedMembers += 1;
      break;
    }
    case 'link-identity':
      break; // identity_link 已在步骤 1 upsert
  }
}

async function hasPendingChange(
  org: OrgRepository, provider: string, draft: ChangeRequestDraft,
): Promise<boolean> {
  const pending = await org.changeRequests.list('pending');
  return pending.some((c) => c.provider === provider
    && c.disappearedSpaceIds.some((id) => draft.disappearedRefs.includes(id)));
}
