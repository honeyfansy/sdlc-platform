/**
 * @dlc/org — InMemory 仓储（测试/默认实现，重启不持久）。
 * 与 PostgresOrgRepository 实现同一 OrgRepository 接口（签名零改动）。
 */
import type {
  ApprovalLog,
  ApprovalRepository,
  ApprovalTicket,
  ApprovalTicketDecision,
  ApprovalTicketDecisionHook,
  ApprovalTicketListFilter,
  ApprovalTicketRepository,
  ApprovalTicketVote,
  ChangeRequest,
  ChangeRequestRepository,
  ChangeRequestStatus,
  IdentityLink,
  IdentityLinkRepository,
  IdentityProvider,
  Membership,
  MembershipListFilter,
  MembershipRepository,
  ReassignmentAudit,
  ReassignmentAuditRepository,
  Requirement,
  RequirementListFilter,
  RequirementRepository,
  RequirementTemplate,
  OrgRepository,
  Space,
  SpaceListFilter,
  SpaceRepository,
  StageAssignment,
  StageAssignmentRepository,
  StageDocument,
  StageDocumentRepository,
  Team,
  TeamMember,
  TeamMemberRepository,
  TeamRepository,
  TemplateRepository,
  User,
  UserRepository,
} from './org-repository.js';
import { ApprovalTicketStateError, runDecisionHook } from './org-repository.js';
import { settleApproval } from './approval-rule.js';

class InMemoryUserRepository implements UserRepository {
  private readonly store = new Map<string, User>();

  async save(user: User): Promise<void> {
    this.store.set(user.id, { ...user });
  }

  async get(id: string): Promise<User | undefined> {
    const u = this.store.get(id);
    return u === undefined ? undefined : { ...u };
  }

  async getByUnionId(unionId: string): Promise<User | undefined> {
    for (const u of this.store.values()) {
      if (u.dingtalkUnionId === unionId) return { ...u };
    }
    return undefined;
  }

  async getByUsername(
    username: string,
    opts?: { authSource?: User['authSource'] },
  ): Promise<User | undefined> {
    for (const u of this.store.values()) {
      if (u.username === username && (opts?.authSource === undefined || u.authSource === opts.authSource)) {
        return { ...u };
      }
    }
    return undefined;
  }

  async list(): Promise<User[]> {
    return [...this.store.values()].map((u) => ({ ...u }));
  }
}

class InMemoryTeamRepository implements TeamRepository {
  private readonly store = new Map<string, Team>();

  async save(team: Team): Promise<void> {
    this.store.set(team.id, { ...team });
  }

  async get(id: string): Promise<Team | undefined> {
    const t = this.store.get(id);
    return t === undefined ? undefined : { ...t };
  }

  async getByCode(code: string): Promise<Team | undefined> {
    for (const t of this.store.values()) {
      if (t.code === code) return { ...t };
    }
    return undefined;
  }

  async list(): Promise<Team[]> {
    return [...this.store.values()].map((t) => ({ ...t }));
  }

  async listByParent(parentId?: string): Promise<Team[]> {
    return [...this.store.values()]
      .filter((t) => (parentId ? t.parentId === parentId : t.parentId === undefined || t.parentId === ''))
      .map((t) => ({ ...t }));
  }
}

class InMemoryTeamMemberRepository implements TeamMemberRepository {
  private readonly store = new Map<string, TeamMember>();

  async save(member: TeamMember): Promise<void> {
    this.store.set(member.id, { ...member });
  }

  async remove(teamId: string, userId: string): Promise<void> {
    for (const [id, m] of this.store) {
      if (m.teamId === teamId && m.userId === userId) this.store.delete(id);
    }
  }

  async listByTeam(teamId: string): Promise<TeamMember[]> {
    return [...this.store.values()].filter((m) => m.teamId === teamId).map((m) => ({ ...m }));
  }

  async listByUser(userId: string): Promise<TeamMember[]> {
    return [...this.store.values()].filter((m) => m.userId === userId).map((m) => ({ ...m }));
  }
}

class InMemoryRequirementRepository implements RequirementRepository {
  private readonly store = new Map<string, Requirement>();

  async save(req: Requirement): Promise<void> {
    this.store.set(req.id, { ...req });
  }

  async get(id: string): Promise<Requirement | undefined> {
    const r = this.store.get(id);
    return r === undefined ? undefined : { ...r };
  }

  async getByProjectId(projectId: string): Promise<Requirement | undefined> {
    for (const r of this.store.values()) {
      if (r.projectId === projectId) return { ...r };
    }
    return undefined;
  }

  async list(filter: RequirementListFilter = {}): Promise<Requirement[]> {
    const rows = this.filtered(filter);
    const offset = filter.offset ?? 0;
    const end = filter.limit !== undefined ? offset + filter.limit : undefined;
    return rows.slice(offset, end).map((r) => ({ ...r }));
  }

  async count(filter: RequirementListFilter = {}): Promise<number> {
    return this.filtered(filter).length;
  }

  private filtered(filter: RequirementListFilter): Requirement[] {
    let rows = [...this.store.values()];
    if (filter.teamId !== undefined) rows = rows.filter((r) => r.teamId === filter.teamId);
    if (filter.lifecycle !== undefined) rows = rows.filter((r) => r.lifecycle === filter.lifecycle);
    return rows;
  }
}

class InMemoryStageAssignmentRepository implements StageAssignmentRepository {
  private readonly store = new Map<string, StageAssignment>();

  async save(assignment: StageAssignment): Promise<void> {
    this.store.set(assignment.id, {
      ...assignment,
      ownerIds: [...assignment.ownerIds],
      approverIds: [...assignment.approverIds],
    });
  }

  async listByRequirement(requirementId: string): Promise<StageAssignment[]> {
    return [...this.store.values()]
      .filter((a) => a.requirementId === requirementId)
      .map((a) => ({ ...a, ownerIds: [...a.ownerIds], approverIds: [...a.approverIds] }));
  }
}

class InMemoryApprovalRepository implements ApprovalRepository {
  private readonly store = new Map<string, ApprovalLog>();

  async save(log: ApprovalLog): Promise<void> {
    this.store.set(log.id, { ...log });
  }

  async listByRequirement(requirementId: string): Promise<ApprovalLog[]> {
    return [...this.store.values()]
      .filter((l) => l.requirementId === requirementId)
      .map((l) => ({ ...l }));
  }
}

class InMemoryTemplateRepository implements TemplateRepository {
  private readonly store = new Map<string, RequirementTemplate>();

  async save(template: RequirementTemplate): Promise<void> {
    this.store.set(template.id, {
      ...template,
      stages: template.stages.map((s) => ({ ...s })),
    });
  }

  async get(id: string): Promise<RequirementTemplate | undefined> {
    const t = this.store.get(id);
    return t === undefined ? undefined : { ...t, stages: t.stages.map((s) => ({ ...s })) };
  }

  async list(enabledOnly = true): Promise<RequirementTemplate[]> {
    return [...this.store.values()]
      .filter((t) => !enabledOnly || t.enabled)
      .map((t) => ({ ...t, stages: t.stages.map((s) => ({ ...s })) }));
  }
}

class InMemoryApprovalTicketRepository implements ApprovalTicketRepository {
  private readonly store = new Map<string, ApprovalTicket>();

  async save(ticket: ApprovalTicket): Promise<void> {
    this.store.set(ticket.id, {
      ...ticket,
      approverIds: [...ticket.approverIds],
      ...(ticket.approvals !== undefined
        ? { approvals: ticket.approvals.map((v) => ({ ...v })) }
        : {}),
    });
  }

  async get(id: string): Promise<ApprovalTicket | undefined> {
    const t = this.store.get(id);
    return t === undefined
      ? undefined
      : {
          ...t,
          approverIds: [...t.approverIds],
          ...(t.approvals !== undefined
            ? { approvals: t.approvals.map((v) => ({ ...v })) }
            : {}),
        };
  }

  async list(filter: ApprovalTicketListFilter = {}): Promise<ApprovalTicket[]> {
    const offset = filter.offset ?? 0;
    const end = filter.limit !== undefined ? offset + filter.limit : undefined;
    // 待批在前，其余按创建时间倒序（最新在前）
    return this.filtered(filter)
      .sort(
        (a, b) =>
          Number(b.status === 'pending') - Number(a.status === 'pending') ||
          (b.createdAt ?? '').localeCompare(a.createdAt ?? ''),
      )
      .slice(offset, end)
      .map((t) => ({
        ...t,
        approverIds: [...t.approverIds],
        ...(t.approvals !== undefined
          ? { approvals: t.approvals.map((v) => ({ ...v })) }
          : {}),
      }));
  }

  async count(filter: ApprovalTicketListFilter = {}): Promise<number> {
    return this.filtered(filter).length;
  }

  private filtered(filter: ApprovalTicketListFilter): ApprovalTicket[] {
    let rows = [...this.store.values()];
    const { status, requirementId, approverId } = filter;
    if (status !== undefined) rows = rows.filter((t) => t.status === status);
    if (requirementId !== undefined) rows = rows.filter((t) => t.requirementId === requirementId);
    if (approverId !== undefined) rows = rows.filter((t) => t.approverIds.includes(approverId));
    return rows;
  }

  async decide(
    id: string,
    decision: ApprovalTicketDecision,
    onDecision?: ApprovalTicketDecisionHook,
  ): Promise<ApprovalTicket> {
    const ticket = this.store.get(id);
    if (ticket === undefined) {
      throw new Error(`审批单不存在: ${id}`);
    }
    if (ticket.status !== 'pending') {
      const done = ticket.status === 'approved' ? '已通过' : '已驳回';
      throw new ApprovalTicketStateError(`审批单 ${id} ${done}，不可重复裁决`);
    }
    const rule = ticket.approvalRule ?? 'any';
    if (!ticket.approverIds.includes(decision.approverId)) {
      throw new Error(`审批人 ${decision.approverId} 不在审批名单`);
    }
    const votes = ticket.approvals ?? [];
    if (votes.some((v) => v.approverId === decision.approverId)) {
      throw new ApprovalTicketStateError(`审批人 ${decision.approverId} 已裁决，不可重复投票`);
    }
    const vote: ApprovalTicketVote = {
      approverId: decision.approverId,
      decision: decision.decision,
      ...(decision.comment?.trim() ? { comment: decision.comment.trim() } : {}),
      decidedAt: new Date().toISOString(),
    };
    const nextVotes = [...votes, vote];
    const outcome = settleApproval(rule, nextVotes, ticket.approverIds);
    const decided: ApprovalTicket = {
      ...ticket,
      approvals: nextVotes,
      ...(outcome.settled && outcome.status !== undefined
        ? {
            status: outcome.status,
            decision: outcome.status === 'approved' ? 'approve' : 'reject',
            ...(vote.comment !== undefined ? { comment: vote.comment } : {}),
            decidedAt: vote.decidedAt,
          }
        : {}),
    };
    const storedApprovals = nextVotes.map((v) => ({ ...v }));
    const stored: ApprovalTicket = {
      ...decided,
      approverIds: [...decided.approverIds],
      approvals: storedApprovals,
    };
    this.store.set(stored.id, stored);
    const result = {
      ...stored,
      approverIds: [...stored.approverIds],
      approvals: storedApprovals,
    };
    // #9 定案后回调（仅进入终态时触发；失败旁路记日志，不阻断裁决落库）
    if (outcome.settled && outcome.status !== undefined) {
      await runDecisionHook(onDecision, result, decision);
    }
    return result;
  }
}

class InMemoryStageDocumentRepository implements StageDocumentRepository {
  private readonly store = new Map<string, StageDocument>();

  /** 读侧归一化：docType/docKey/docName 缺省回退（旧数据/内存测试数据向后兼容）。 */
  private normalize(doc: StageDocument): StageDocument {
    return {
      ...doc,
      docType: doc.docType ?? 'default',
      docKey: doc.docKey ?? doc.id,
      docName: doc.docName ?? doc.title,
    };
  }

  async save(doc: StageDocument): Promise<void> {
    this.store.set(doc.id, this.normalize(doc));
  }

  async get(id: string): Promise<StageDocument | undefined> {
    const d = this.store.get(id);
    return d === undefined ? undefined : { ...d };
  }

  async listByStage(requirementId: string, stageId: string): Promise<StageDocument[]> {
    return [...this.store.values()]
      .filter((d) => d.requirementId === requirementId && d.stageId === stageId)
      .map((d) => this.normalize(d))
      // 新→旧（与 Postgres ORDER BY uploaded_at DESC, id DESC 同序）
      .sort(
        (a, b) =>
          b.uploadedAt.localeCompare(a.uploadedAt) || b.id.localeCompare(a.id),
      );
  }

  async latestByStage(requirementId: string, stageId: string): Promise<StageDocument | undefined> {
    const docs = await this.listByStage(requirementId, stageId);
    return docs[0] === undefined ? undefined : { ...docs[0] };
  }
}

class InMemoryReassignmentAuditRepository implements ReassignmentAuditRepository {
  private readonly store = new Map<string, ReassignmentAudit>();

  async save(record: ReassignmentAudit): Promise<void> {
    this.store.set(record.id, { ...record });
  }

  async listByRequirement(requirementId: string): Promise<ReassignmentAudit[]> {
    return [...this.store.values()].filter((r) => r.requirementId === requirementId);
  }

  async listByStage(requirementId: string, stageId: string): Promise<ReassignmentAudit[]> {
    return [...this.store.values()].filter(
      (r) => r.requirementId === requirementId && r.stageId === stageId,
    );
  }
}

// ===========================================================================
// 身份与空间域（阶段 1）
// ===========================================================================

function isActive(m: Membership, now = Date.now()): boolean {
  return m.expiresAt === undefined || Date.parse(m.expiresAt) > now;
}

class InMemorySpaceRepository implements SpaceRepository {
  private readonly store = new Map<string, Space>();

  async save(space: Space): Promise<void> {
    this.store.set(space.id, { ...space });
  }

  async get(id: string): Promise<Space | undefined> {
    const s = this.store.get(id);
    return s === undefined ? undefined : { ...s };
  }

  async getBySourceRef(sourceRef: string): Promise<Space | undefined> {
    const s = [...this.store.values()].find((x) => x.sourceRef === sourceRef);
    return s === undefined ? undefined : { ...s };
  }

  async list(filter?: SpaceListFilter): Promise<Space[]> {
    return [...this.store.values()]
      .filter((s) => filter?.type === undefined || s.type === filter.type)
      .filter((s) => filter?.status === undefined || s.status === filter.status)
      .map((s) => ({ ...s }));
  }

  async archive(id: string): Promise<void> {
    const s = this.store.get(id);
    if (s !== undefined) this.store.set(id, { ...s, status: 'archived' });
  }
}

class InMemoryMembershipRepository implements MembershipRepository {
  private readonly store = new Map<string, Membership>();

  async save(member: Membership): Promise<void> {
    this.store.set(member.id, { ...member });
  }

  async get(id: string): Promise<Membership | undefined> {
    const m = this.store.get(id);
    return m === undefined ? undefined : { ...m };
  }

  async find(
    userId: string,
    spaceId: string,
    source: Membership['source'],
  ): Promise<Membership | undefined> {
    const m = [...this.store.values()].find(
      (x) => x.userId === userId && x.spaceId === spaceId && x.source === source,
    );
    return m === undefined ? undefined : { ...m };
  }

  async list(filter?: MembershipListFilter): Promise<Membership[]> {
    return [...this.store.values()]
      .filter((m) => filter?.userId === undefined || m.userId === filter.userId)
      .filter((m) => filter?.spaceId === undefined || m.spaceId === filter.spaceId)
      .filter((m) => filter?.source === undefined || m.source === filter.source)
      .filter((m) => filter?.activeOnly !== true || isActive(m))
      .map((m) => ({ ...m }));
  }

  async listByUser(userId: string, activeOnly = true): Promise<Membership[]> {
    return this.list({ userId, activeOnly });
  }

  async listBySpace(spaceId: string, source?: Membership['source']): Promise<Membership[]> {
    return this.list({ spaceId, source });
  }

  async remove(id: string): Promise<void> {
    this.store.delete(id);
  }

  async removeByKey(userId: string, spaceId: string, source: Membership['source']): Promise<void> {
    for (const [id, m] of this.store) {
      if (m.userId === userId && m.spaceId === spaceId && m.source === source) {
        this.store.delete(id);
      }
    }
  }
}

class InMemoryIdentityLinkRepository implements IdentityLinkRepository {
  private readonly store = new Map<string, IdentityLink>();

  async save(link: IdentityLink): Promise<void> {
    this.store.set(link.id, { ...link });
  }

  async get(id: string): Promise<IdentityLink | undefined> {
    const l = this.store.get(id);
    return l === undefined ? undefined : { ...l };
  }

  async getByExternal(provider: IdentityProvider, externalId: string): Promise<IdentityLink | undefined> {
    const l = [...this.store.values()].find(
      (x) => x.provider === provider && x.externalId === externalId,
    );
    return l === undefined ? undefined : { ...l };
  }

  async listByUser(userId: string): Promise<IdentityLink[]> {
    return [...this.store.values()].filter((l) => l.userId === userId).map((l) => ({ ...l }));
  }

  async remove(id: string): Promise<void> {
    this.store.delete(id);
  }
}

class InMemoryChangeRequestRepository implements ChangeRequestRepository {
  private readonly store = new Map<string, ChangeRequest>();

  async save(req: ChangeRequest): Promise<void> {
    this.store.set(req.id, { ...req });
  }

  async get(id: string): Promise<ChangeRequest | undefined> {
    const r = this.store.get(id);
    return r === undefined ? undefined : { ...r };
  }

  async list(status?: ChangeRequestStatus): Promise<ChangeRequest[]> {
    return [...this.store.values()]
      .filter((r) => status === undefined || r.status === status)
      .map((r) => ({ ...r }));
  }

  async confirm(id: string, resolution: NonNullable<ChangeRequest['resolution']>): Promise<ChangeRequest> {
    const r = this.store.get(id);
    if (r === undefined) throw new Error(`变更单不存在: ${id}`);
    const updated = { ...r, status: 'confirmed' as const, resolution, updatedAt: new Date().toISOString() };
    this.store.set(id, updated);
    return { ...updated };
  }

  async reject(id: string): Promise<void> {
    const r = this.store.get(id);
    if (r === undefined) throw new Error(`变更单不存在: ${id}`);
    this.store.set(id, { ...r, status: 'rejected', updatedAt: new Date().toISOString() });
  }
}

/** 组装一个全内存 OrgRepository（默认 / 测试用）。 */
export function createInMemoryOrgRepository(): OrgRepository {
  return {
    users: new InMemoryUserRepository(),
    teams: new InMemoryTeamRepository(),
    members: new InMemoryTeamMemberRepository(),
    requirements: new InMemoryRequirementRepository(),
    stageAssignments: new InMemoryStageAssignmentRepository(),
    approvals: new InMemoryApprovalRepository(),
    templates: new InMemoryTemplateRepository(),
    approvalTickets: new InMemoryApprovalTicketRepository(),
    stageDocuments: new InMemoryStageDocumentRepository(),
    reassignmentAudits: new InMemoryReassignmentAuditRepository(),
    spaces: new InMemorySpaceRepository(),
    memberships: new InMemoryMembershipRepository(),
    identityLinks: new InMemoryIdentityLinkRepository(),
    changeRequests: new InMemoryChangeRequestRepository(),
  };
}
