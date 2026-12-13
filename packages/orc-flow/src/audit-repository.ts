/**
 * AuditRepository —— 审计日志仓储抽象（append-only，真实 DB 接线第四步，N-08 审计要求）。
 *
 * 定位：**不可变审计链**（谁在什么时间对哪个项目/阶段做了什么动作、裁决/原因/requestId），
 * 只 append、永不 UPDATE/DELETE。与观测 TraceEvent（span 树）职责不同：
 * - TraceEvent = 运行时执行观测（性能/链路），可聚合、可丢弃；
 * - audit_log = 治理审计事实（人/系统关键动作），必须持久、可追溯（Level 2 Traceability 指标）。
 *
 * FlowEngineImpl 在关键动作点（启动/落态/决策/重跑/暂停）append 审计记录；
 * append 失败只记日志不阻断主流程（审计旁路，与 emit() 同风格）。
 *
 * 依赖边界（AT-1）：本文件零依赖（纯类型 + 内存实现）。
 */

/** 审计动作全集（审计链的事件类型；决策类与 submitDecision/CommandEnvelope 语义对齐）。 */
export type AuditAction =
  | 'workflow-start'
  | 'stage-done'
  | 'stage-blocked'
  | 'approve'
  | 'reject'
  | 'request-changes'
  | 'retry-stage'
  | 'rollback'
  | 'pause'
  | 'resume'
  | 'stage-transition'
  | 'cancel-stage'
  | 'abort-pipeline';

/** 一条不可变审计事实（与 audit_log 表列一一对应；timestamp 为引擎 now() ISO 字符串）。 */
export interface AuditRecord {
  action: AuditAction;
  /** 动作主体：决策类 = decision.reviewer（审查人）；引擎系统动作 = 'system'。 */
  actor: string;
  projectId: string;
  stageId?: string;
  /** 命令 requestId（AT-5 幂等键，审计侧便于按命令追溯）。 */
  requestId?: string;
  /** 决策内容（approve/reject/request-changes），仅决策类审计携带。 */
  decision?: string;
  /** 原因（决策 comment / 门禁拦截摘要 / 重跑原因 / 暂停原因）。 */
  reason?: string;
  timestamp: string;
}

/** 审计仓储查询过滤（append / list / count；实现：InMemoryAuditRepository / PostgresAuditRepository）。 */
export interface AuditListFilter {
  projectId?: string;
  stageId?: string;
  /** 分页：条数上限（缺省 = 全量，向后兼容）。 */
  limit?: number;
  /** 分页：偏移（缺省 0）。 */
  offset?: number;
  /** 排序：asc = 时间升序（缺省）；desc = 时间降序（最近在前）。 */
  order?: 'asc' | 'desc';
}

/** 审计仓储接缝（append / list / count；实现：InMemoryAuditRepository / PostgresAuditRepository）。 */
export interface AuditRepository {
  /** append-only：追加一条审计记录（永不 UPDATE/DELETE）。 */
  append(record: AuditRecord): Promise<void>;
  /** 按 projectId / stageId 过滤 + 排序/分页查询。 */
  list(filter?: AuditListFilter): Promise<AuditRecord[]>;
  /** 命中数（供分页 total；与 list 同过滤，不含 limit/offset）。 */
  count(filter?: { projectId?: string; stageId?: string }): Promise<number>;
}

/**
 * 内存实现（MVP / 单测 / 无 DB 环境兜底）：进程内数组，重启即失——仅用于
 * 语义验证与控制面开发；生产接线用 PostgresAuditRepository。
 */
export class InMemoryAuditRepository implements AuditRepository {
  private readonly records: AuditRecord[] = [];

  async append(record: AuditRecord): Promise<void> {
    // 浅拷贝隔离：调用方后续变更 record 不影响已 append 记录（审计事实不可变）。
    this.records.push({ ...record });
  }

  private filtered(filter?: AuditListFilter): AuditRecord[] {
    let records = this.records;
    if (filter?.projectId !== undefined) {
      records = records.filter((r) => r.projectId === filter.projectId);
    }
    if (filter?.stageId !== undefined) {
      records = records.filter((r) => r.stageId === filter.stageId);
    }
    return records;
  }

  async list(filter?: AuditListFilter): Promise<AuditRecord[]> {
    const desc = filter?.order === 'desc';
    const sorted = this.filtered(filter)
      .slice()
      .sort((a, b) =>
        desc ? b.timestamp.localeCompare(a.timestamp) : a.timestamp.localeCompare(b.timestamp),
      );
    const offset = filter?.offset ?? 0;
    const end = filter?.limit !== undefined ? offset + filter.limit : undefined;
    return sorted.slice(offset, end).map((r) => ({ ...r }));
  }

  async count(filter?: { projectId?: string; stageId?: string }): Promise<number> {
    return this.filtered(filter).length;
  }
}
