/**
 * @dlc/authorize — 判定引擎（纯函数，零外部依赖）。
 *
 * 评估顺序（设计文档 §6.3）：
 *   1. 权限边界检查（超出天花板直接拒绝）
 *   2. 显式 deny 命中 → 拒绝（一票否决）
 *   3. 合并 allow（并集），任一命中即允许
 *   4. 无 allow 命中 → 默认拒绝
 *
 * 精确授权（grant）作为逃生通道，与策略走同一评估链。
 */

import type {
  DecisionRequest,
  DecisionResponse,
  DelegationRequest,
  DelegationResponse,
  Grant,
  PermissionBoundary,
  Policy,
  PolicyCondition,
} from './types.js';

/** 动作匹配：精确相等，或模块级前缀（'requirement' 匹配 'requirement:read'）。 */
export function actionMatches(pattern: string, action: string): boolean {
  if (pattern === '*') return true; // 全局允许
  if (pattern === action) return true;
  if (pattern.endsWith(':*')) return action.startsWith(pattern.slice(0, -1));
  // 模块级：'requirement' 覆盖 'requirement:xxx'
  if (!pattern.includes(':')) return action === pattern || action.startsWith(`${pattern}:`);
  return false;
}

/** 解析 ${subject.xxx} / ${resource.xxx} 占位符。未命中路径返回 undefined。 */
function resolvePath(expr: string, req: DecisionRequest): unknown {
  const m = /^\$\{(subject|resource)\.(.+)\}$/.exec(expr);
  if (m === null) return expr;
  const [, root, path] = m;
  const base = root === 'subject'
    ? { ...req.subject.attributes, userId: req.subject.userId, qualifications: req.subject.qualifications }
    : { ...req.resource.attributes, type: req.resource.type, id: req.resource.id };
  let cur: unknown = base;
  for (const key of (path ?? '').split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** 条件求值。任一条件不满足即返回 false。 */
export function conditionHolds(cond: PolicyCondition | undefined, req: DecisionRequest): boolean {
  if (cond === undefined) return true;
  const left = resolvePath(cond.left, req);
  const right = Array.isArray(cond.right) ? cond.right : resolvePath(String(cond.right ?? ''), req);
  switch (cond.op) {
    case 'eq':
      return left === right;
    case 'ne':
      return left !== right;
    case 'in':
      return Array.isArray(right) && right.includes(left);
    case 'notIn':
      return Array.isArray(right) && !right.includes(left);
    case 'contains':
      return Array.isArray(left) && left.includes(right);
    default:
      return false;
  }
}

/** 策略是否命中当前请求（含生效时间与资源类型、动作、匹配、条件）。 */
export function policyMatches(policy: Policy, req: DecisionRequest): boolean {
  if (!policy.enabled) return false;
  if (policy.resourceType !== '*' && policy.resourceType !== req.resource.type) return false;
  if (!policy.actions.some((a) => actionMatches(a, req.action))) return false;

  const at = req.at === undefined ? Date.now() : Date.parse(req.at);
  if (policy.effectiveFrom !== undefined && Date.parse(policy.effectiveFrom) > at) return false;
  if (policy.effectiveTo !== undefined && Date.parse(policy.effectiveTo) < at) return false;

  if (policy.match.type === 'exact') {
    const ids = Array.isArray(policy.match.expression) ? policy.match.expression : [policy.match.expression];
    if (!ids.includes(req.resource.id)) return false;
  } else {
    // attribute 模式：表达式形如 'space in subject.qualifications'
    // 解析 'X in Y' / 'X notIn Y'，X 取资源属性值，Y 为主体资格或属性数组
    const expr = typeof policy.match.expression === 'string' ? policy.match.expression : '';
    if (expr === 'always') {
      // 无条件命中（配合 condition 或全局策略使用）
    } else {
    const m = /^(\S+)\s+(in|notIn)\s+(\S+)$/.exec(expr);
    if (m === null) {
      // 无法解析的表达式不命中（fail-closed）
      return false;
    }
    const [, leftKey, op, rightKey] = m;
    const leftVal = resolvePath(`\${resource.${leftKey}}`, req);
    // rightKey 已含前缀（如 'subject.qualifications' 或 'resource.attrs.x'），直接包成占位符
    const rightPath = rightKey?.startsWith('$') ? rightKey : `\${${rightKey}}`;
    const rightVal = resolvePath(rightPath, req);
    const inRight = Array.isArray(rightVal) && rightVal.includes(leftVal);
    if (op === 'in' && !inRight) return false;
    if (op === 'notIn' && inRight) return false;
    }
  }

  return conditionHolds(policy.condition, req);
}

/** 权限边界检查：主体角色允许的动作与资源类型。 */
export function withinBoundary(
  req: DecisionRequest,
  role: string | undefined,
  boundaries: PermissionBoundary[],
): boolean {
  if (role === undefined) return true; // 无边界约束
  const boundary = boundaries.find((b) => b.role === role);
  if (boundary === undefined) return true;
  const actionOk = boundary.allowedActions.some((a) => actionMatches(a, req.action));
  const resourceOk = boundary.allowedResourceTypes.includes(req.resource.type);
  return actionOk && resourceOk;
}

/** 精确授权是否命中且未过期。 */
function grantMatches(grant: Grant, req: DecisionRequest, effect: Grant['effect']): boolean {
  if (grant.effect !== effect) return false;
  if (grant.subjectId !== req.subject.userId) return false;
  if (grant.resourceId !== req.resource.id) return false;
  if (grant.expiresAt === undefined) return true;
  const at = req.at === undefined ? Date.now() : Date.parse(req.at);
  return Date.parse(grant.expiresAt) > at;
}

/**
 * 主判定入口。
 * @param req 判定请求（上下文由业务侧推入）
 * @param policies 策略集合
 * @param opts 可选项：精确授权、权限边界、主体角色
 */
export function decide(
  req: DecisionRequest,
  policies: Policy[],
  opts: {
    grants?: Grant[];
    boundaries?: PermissionBoundary[];
    subjectRole?: string;
  } = {},
): DecisionResponse {
  const trace: string[] = [];

  // 1. 边界检查
  if (opts.boundaries !== undefined && !withinBoundary(req, opts.subjectRole, opts.boundaries)) {
    trace.push('boundary-exceeded');
    return { decision: 'deny', reason: 'boundary-exceeded', trace };
  }

  // 2. 显式 deny 优先（策略 + 精确授权）
  const denyPolicy = policies.find((p) => p.effect === 'deny' && policyMatches(p, req));
  if (denyPolicy !== undefined) {
    trace.push(`deny:${denyPolicy.id}`);
    return { decision: 'deny', reason: 'explicit-deny', matchedPolicyId: denyPolicy.id, trace };
  }
  const denyGrant = (opts.grants ?? []).find((g) => grantMatches(g, req, 'deny'));
  if (denyGrant !== undefined) {
    trace.push(`grant-deny:${denyGrant.id}`);
    return { decision: 'deny', reason: 'grant-deny', matchedPolicyId: denyGrant.id, trace };
  }

  // 3. allow 并集（策略 + 精确授权）
  const allowPolicy = policies.find((p) => p.effect === 'allow' && policyMatches(p, req));
  if (allowPolicy !== undefined) {
    trace.push(`allow:${allowPolicy.id}`);
    return { decision: 'allow', reason: 'allow-match', matchedPolicyId: allowPolicy.id, trace };
  }
  const allowGrant = (opts.grants ?? []).find((g) => grantMatches(g, req, 'allow'));
  if (allowGrant !== undefined) {
    trace.push(`grant-allow:${allowGrant.id}`);
    return { decision: 'allow', reason: 'grant-allow', matchedPolicyId: allowGrant.id, trace };
  }

  // 4. 默认拒绝
  trace.push('no-allow');
  return { decision: 'deny', reason: 'no-allow', trace };
}

/**
 * 委托授权判定：三重约束。
 *   范围：目标 space 必须在该角色资格内
 *   上限：授予的角色不得高于委托者角色（owner > manager > approver > member）
 *   能力隔离：授权能力本身不随普通权限继承，只有 owner/manager 可委托
 */
const ROLE_LEVEL: Record<string, number> = { member: 1, approver: 2, manager: 3, owner: 4 };

export function canDelegate(req: DelegationRequest): DelegationResponse {
  const delegatorLevel = ROLE_LEVEL[req.delegator.role] ?? 0;
  const grantedLevel = ROLE_LEVEL[req.grantedRole] ?? 0;

  // 能力隔离：只有 owner / manager 具备委托能力
  if (delegatorLevel < 3) {
    return { allowed: false, reason: 'delegation-capability' };
  }
  // 范围约束：目标 space 必须在资格内
  const qualification = `space:${req.targetSpace}`;
  if (!req.delegator.qualifications.includes(qualification)) {
    return { allowed: false, reason: 'delegation-scope' };
  }
  // 改角色比加成员更高权限：仅 owner 可改角色
  if (req.action === 'space:change-role' && delegatorLevel < 4) {
    return { allowed: false, reason: 'delegation-capacity' };
  }
  // 上限约束：不能授予高于自身的角色
  if (grantedLevel >= delegatorLevel) {
    return { allowed: false, reason: 'delegation-capacity' };
  }
  return { allowed: true, reason: 'ok' };
}
