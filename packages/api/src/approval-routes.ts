/**
 * @dlc/api — 高危操作审批单路由（G-15，WBS 7.2/5.6：待批队列 + 异步审批 + 审计记录）。
 *
 * 语义：高危操作（AI 产物合并/发布/删除、依赖源变更等）创建审批单进入待批队列；
 * 审批异步进行（不阻塞流程执行）；任一审批人裁决即定案，终态不可再裁决。
 * 数据源 = @dlc/org 的 approvalTickets 子仓储（InMemory/Postgres 双实现）。
 *
 * 路由清单：
 *   POST /api/v1/approval-tickets              → save（创建审批单；requirementId/operation/
 *                                                 risk/description/requesterId/approverIds 必填）
 *   GET  /api/v1/approval-tickets              → list（?status=pending|approved|rejected 待批队列；
 *                                                 ?requirementId / ?approverId=待我审批）
 *   GET  /api/v1/approval-tickets/:id          → get(id)（不存在 → 404 ApiResourceNotFoundError）
 *   POST /api/v1/approval-tickets/:id/decide   → decide(id, {approverId, decision, comment?})
 *                                                 （非 pending 裁决 → 409）
 */
import type { FastifyInstance } from 'fastify';
import type { ApprovalTicket, ApprovalTicketDecision, OrgRepository } from '@dlc/org';
import { ApprovalTicketStateError } from '@dlc/org';
import type { AuditRepository } from '@dlc/orc-flow';
// 运行时 live binding：仅请求处理器内引用（模块求值期不读取），与 app.ts 的循环导入安全。
import { ApiResourceNotFoundError } from './app.js';

export interface ApprovalRoutesDeps {
  org: OrgRepository;
  /**
   * 审计仓储（#9：@dlc/orc-flow 的 append-only 审计链，Postgres 落 audit_log 表；
   * 内存装配无 pool 时为 undefined → console 标注兜底）。
   */
  auditRepository?: AuditRepository;
}

function uuid(): string {
  return crypto.randomUUID();
}

function now(): string {
  return new Date().toISOString();
}

/** 请求体最小字段断言，避免 undefined 穿透（与 org-routes.requireString 同款）。 */
function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw Object.assign(new Error(`${field} 必填`), { statusCode: 400 });
  }
  return value.trim();
}

/** 审批单状态机冲突（非 pending 裁决 → 409，经 app.ts 统一错误映射）。 */
class ApprovalTicketConflictError extends Error {
  readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = 'ApprovalTicketConflictError';
  }
}

/**
 * #9 高危审批单裁决 → 执行联动（MVP：裁决 → 审计留痕/标记 + 回调钩子）。
 *
 * 由 ApprovalTicketRepository.decide 的 onDecision 钩子在「定案后」调用（仅终态触发）；
 * 回调失败由 org 层 runDecisionHook 旁路（记日志不阻断裁决落库），此处异常不影响裁决响应。
 *
 * TODO(#9)：具体高危操作的执行/放行/回滚在此接线——按 ticket.operation 映射动作：
 *  - approve（已放行高危操作）：merge-artifact → 触发 flowEngine 发布合并；
 *    publish-artifact → 放行部署；change-dependency-source → 切换依赖源。
 *  - reject（已阻止）：delete-artifact → 阻止删除；change-dependency-source → 回滚依赖源。
 *  业务层定义 operation → 动作映射表后在此调用 flowEngine / 对应执行器（MVP 只做审计 + 标记）。
 */
async function handleTicketDecision(
  ticket: ApprovalTicket,
  decision: ApprovalTicketDecision,
  deps: ApprovalRoutesDeps,
): Promise<void> {
  const approved = ticket.status === 'approved';
  const marker = approved ? '已放行高危操作' : '已阻止';
  if (deps.auditRepository !== undefined) {
    // 审计留痕（append-only 审计链；actor=审批人，projectId=需求/项目，decision/reason 可追溯）
    await deps.auditRepository.append({
      action: approved ? 'approve' : 'reject',
      actor: decision.approverId,
      projectId: ticket.requirementId,
      decision: ticket.decision ?? decision.decision,
      reason: ticket.comment ?? ticket.description,
      timestamp: ticket.decidedAt ?? now(),
    });
    return;
  }
  // 无审计仓储（内存装配）→ console 标注裁决联动结果（审计旁路兜底）
  console.log(
    `[approval-ticket] ${ticket.id} ${marker}（${ticket.operation}，审批人 ${decision.approverId}）`,
  );
}

/** 注册高危操作审批单路由（在 buildApp 内调用，见 app.ts）。 */
export function registerApprovalRoutes(app: FastifyInstance, deps: ApprovalRoutesDeps): void {
  const { org } = deps;

  // =========================================================================
  // 待批队列 / 列表（?status / ?requirementId / ?approverId=待我审批）
  // =========================================================================

  app.get<{ Querystring: { status?: string; requirementId?: string; approverId?: string; page?: string; pageSize?: string } }>(
    '/api/v1/approval-tickets',
    async (request) => {
      const { status, requirementId, approverId } = request.query;
      const page = Math.max(1, Number.parseInt(request.query.page ?? '1', 10) || 1);
      const pageSize = Math.min(100, Math.max(1, Number.parseInt(request.query.pageSize ?? '20', 10) || 20));
      const filter = {
        ...(status === 'pending' || status === 'approved' || status === 'rejected'
          ? { status } as const
          : {}),
        ...(requirementId !== undefined && requirementId.trim() !== ''
          ? { requirementId: requirementId.trim() }
          : {}),
        ...(approverId !== undefined && approverId.trim() !== ''
          ? { approverId: approverId.trim() }
          : {}),
      };
      const [items, total] = await Promise.all([
        org.approvalTickets.list({ ...filter, limit: pageSize, offset: (page - 1) * pageSize }),
        org.approvalTickets.count(filter),
      ]);
      return { items, total, page, pageSize };
    },
  );

  // =========================================================================
  // 创建审批单（高危操作发起 → 进入待批队列）
  // =========================================================================

  app.post('/api/v1/approval-tickets', { preHandler: app.requireAuth }, async (request) => {
    const body = (request.body ?? {}) as {
      requirementId?: unknown;
      operation?: unknown;
      risk?: unknown;
      description?: unknown;
      requesterId?: unknown;
      approverIds?: unknown;
    };
    const requirementId = requireString(body.requirementId, 'requirementId');
    const operation = requireString(body.operation, 'operation');
    const risk = body.risk === 'critical' ? 'critical' : body.risk === 'high' ? 'high' : undefined;
    if (risk === undefined) {
      throw Object.assign(new Error('risk 必填（high / critical）'), { statusCode: 400 });
    }
    const description = requireString(body.description, 'description');
    const requesterId = requireString(body.requesterId, 'requesterId');
    const approverIds = Array.isArray(body.approverIds)
      ? body.approverIds
          .map(String)
          .map((s) => s.trim())
          .filter((s) => s !== '')
      : [];
    if (approverIds.length === 0) {
      throw Object.assign(new Error('approverIds 至少一个审批人'), { statusCode: 400 });
    }

    const ticket: ApprovalTicket = {
      id: uuid(),
      requirementId,
      operation,
      risk,
      description,
      status: 'pending',
      requesterId,
      approverIds,
      createdAt: now(),
    };
    await org.approvalTickets.save(ticket);
    return ticket;
  });

  // =========================================================================
  // 审批单详情（审计记录查询入口）
  // =========================================================================

  app.get<{ Params: { id: string } }>('/api/v1/approval-tickets/:id', async (request) => {
    const ticket = await org.approvalTickets.get(request.params.id);
    if (ticket === undefined) {
      throw new ApiResourceNotFoundError(`审批单不存在: ${request.params.id}`);
    }
    return ticket;
  });

  // =========================================================================
  // 异步审批裁决（approve / reject + comment；仅 pending 可裁决）
  // =========================================================================

  app.post<{ Params: { id: string } }>(
    '/api/v1/approval-tickets/:id/decide',
    { preHandler: app.requireAuth },
    async (request) => {
    const id = request.params.id;
    // 预检存在性 → 404（与 prompt-routes 同款；decide 内部状态机冲突单独映射 409）
    if ((await org.approvalTickets.get(id)) === undefined) {
      throw new ApiResourceNotFoundError(`审批单不存在: ${id}`);
    }

    const body = (request.body ?? {}) as {
      approverId?: unknown;
      decision?: unknown;
      comment?: unknown;
    };
    const approverId = requireString(body.approverId, 'approverId');
    const decision = body.decision === 'reject' ? 'reject' : body.decision === 'approve' ? 'approve' : undefined;
    if (decision === undefined) {
      throw Object.assign(new Error('decision 必填（approve / reject）'), { statusCode: 400 });
    }

    const input: ApprovalTicketDecision = {
      approverId,
      decision,
      ...(typeof body.comment === 'string' && body.comment.trim() !== ''
        ? { comment: body.comment.trim() }
        : {}),
    };
    try {
      // #9 接线：注入 onDecision 定案回调 → 审计留痕/标记 + 高危操作执行联动（TODO）
      return await org.approvalTickets.decide(id, input, (ticket, decidedInput) =>
        handleTicketDecision(ticket, decidedInput, deps),
      );
    } catch (err) {
      if (err instanceof ApprovalTicketStateError) {
        throw new ApprovalTicketConflictError(err.message);
      }
      throw err;
    }
  });
}
