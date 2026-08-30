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
// 运行时 live binding：仅请求处理器内引用（模块求值期不读取），与 app.ts 的循环导入安全。
import { ApiResourceNotFoundError } from './app.js';

export interface ApprovalRoutesDeps {
  org: OrgRepository;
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

/** 注册高危操作审批单路由（在 buildApp 内调用，见 app.ts）。 */
export function registerApprovalRoutes(app: FastifyInstance, deps: ApprovalRoutesDeps): void {
  const { org } = deps;

  // =========================================================================
  // 待批队列 / 列表（?status / ?requirementId / ?approverId=待我审批）
  // =========================================================================

  app.get<{ Querystring: { status?: string; requirementId?: string; approverId?: string } }>(
    '/api/v1/approval-tickets',
    async (request) => {
      const { status, requirementId, approverId } = request.query;
      return org.approvalTickets.list({
        ...(status === 'pending' || status === 'approved' || status === 'rejected'
          ? { status }
          : {}),
        ...(requirementId !== undefined && requirementId.trim() !== ''
          ? { requirementId: requirementId.trim() }
          : {}),
        ...(approverId !== undefined && approverId.trim() !== ''
          ? { approverId: approverId.trim() }
          : {}),
      });
    },
  );

  // =========================================================================
  // 创建审批单（高危操作发起 → 进入待批队列）
  // =========================================================================

  app.post('/api/v1/approval-tickets', async (request) => {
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

  app.post<{ Params: { id: string } }>('/api/v1/approval-tickets/:id/decide', async (request) => {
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
      return await org.approvalTickets.decide(id, input);
    } catch (err) {
      if (err instanceof ApprovalTicketStateError) {
        throw new ApprovalTicketConflictError(err.message);
      }
      throw err;
    }
  });
}
