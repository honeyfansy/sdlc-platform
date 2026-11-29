/**
 * @dlc/authorize — 权限服务数据模型（身份与权限体系设计 v1）。
 *
 * 叶子包：纯 TS，不依赖任何 @dlc/*。策略与业务数据解耦——
 * 业务数据只带属性，权限服务只持有策略/授权/审计，不持有业务关系。
 */

/** 策略效果。显式 deny 优先于任何 allow。 */
export type PolicyEffect = 'allow' | 'deny';

/** 匹配方式：属性表达式（常规）/ 精确资源标识（例外）。 */
export type MatchType = 'attribute' | 'exact';

/**
 * 策略条件：把主体属性与资源属性做比较。
 * 值支持 `${subject.xxx}` / `${resource.xxx}` 占位符，求值时替换。
 */
export interface PolicyCondition {
  /** 左值路径，如 '${resource.sensitivity}' */
  left: string;
  /** 比较符 */
  op: 'eq' | 'ne' | 'in' | 'notIn' | 'contains';
  /** 右值：常量数组或占位符 */
  right: unknown;
}

export interface PolicyMatch {
  type: MatchType;
  /**
   * attribute 模式：属性表达式，如 'space in subject.qualifications'
   * exact 模式：资源标识列表，如 ['req-001','req-002']
   */
  expression: string | string[];
}

/**
 * 策略 —— 判定规则的最小单元。
 *  - action 支持模块级（'requirement'）与动作级（'requirement:read'）；
 *    模块级匹配时前缀命中即算匹配（如 requirement:* 覆盖 requirement:read）。
 *  - effectiveFrom/To 支持定时生效；为空表示长期有效。
 */
export interface Policy {
  id: string;
  name: string;
  version?: string;
  effect: PolicyEffect;
  actions: string[];
  resourceType: string;
  match: PolicyMatch;
  condition?: PolicyCondition;
  priority?: number;
  effectiveFrom?: string;
  effectiveTo?: string;
  enabled: boolean;
  createdAt?: string;
  updatedAt?: string;
}

/** 精确授权例外：存放于权限服务，不写入业务数据表。 */
export interface Grant {
  id: string;
  resourceId: string;
  subjectId: string;
  effect: PolicyEffect;
  expiresAt?: string;
  createdAt?: string;
}

/** 判定请求：上下文由业务侧组装后推入，权限服务不反查业务关系。 */
export interface DecisionRequest {
  subject: {
    userId: string;
    /** 主体资格（由业务侧从 membership 解析），如 ['space:AIDO/owner'] */
    qualifications: string[];
    /** 主体属性（部门/项目/角色等），供条件求值 */
    attributes?: Record<string, unknown>;
  };
  action: string;
  resource: {
    type: string;
    id: string;
    attributes?: Record<string, unknown>;
  };
  /** 判定时刻；不传取当前时间（用于测试与审计重放） */
  at?: string;
}

export type DecisionReason =
  | 'explicit-deny'
  | 'allow-match'
  | 'grant-allow'
  | 'grant-deny'
  | 'boundary-exceeded'
  | 'no-allow'
  | 'delegation-scope'
  | 'delegation-capacity'
  | 'delegation-capability';

export interface DecisionResponse {
  decision: 'allow' | 'deny';
  reason: DecisionReason;
  matchedPolicyId?: string;
  trace: string[];
}

/** 权限边界：角色能力天花板，误配宽策略也无法突破。 */
export interface PermissionBoundary {
  /** 主体角色 */
  role: string;
  /** 允许的动作（支持通配符后缀，如 'requirement:*'） */
  allowedActions: string[];
  /** 允许的资源类型 */
  allowedResourceTypes: string[];
}

/** 委托授权请求：能力受范围/上限/能力隔离三重约束。 */
export interface DelegationRequest {
  delegator: {
    userId: string;
    role: string;
    qualifications: string[];
  };
  targetSpace: string;
  action: 'space:add-member' | 'space:change-role';
  grantedRole: string;
}

export interface DelegationResponse {
  allowed: boolean;
  reason: DecisionReason | 'ok';
}
