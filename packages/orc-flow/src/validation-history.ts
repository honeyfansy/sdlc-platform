/**
 * ValidationHistory —— 校验历史（缺口⑤：校验留痕 + 按需求查询 + diff 比对 + 下载导出）。
 *
 * 定位：**每次校验（门禁 block/pass/flag、transitionStage post hook 自检）append 一条
 * 不可变校验记录**（谁在什么时间对哪个项目/阶段做了什么校验、结论/违规/裁决者），
 * 只 append、永不 UPDATE/DELETE。与审计链（audit_log，治理动作）职责不同：
 * - AuditRecord = 治理审计事实（启动/决策/重跑/暂停等关键动作，审计链）；
 * - ValidationRecord = 质量校验结论（门禁/hook 对产物的校验结果），是
 *   「哪次不通过、原因是什么」的查询入口（Level 2 Traceability 指标）。
 *
 * FlowEngineImpl 在校验点（applyResult 门禁 block/pass/flag、transitionStage post hook
 * 自检）append 校验记录；append 失败只记日志不阻断主流程（校验历史是**旁路**，
 * append-only，与 audit()/emit() 同风格）。
 *
 * 依赖边界（AT-1）：本文件零依赖（纯类型 + 内存实现）。
 */

/** 校验结论：pass 通过 / block 不通过（门禁或 hook 拦截）/ flag 标记风险但放行。 */
export type ValidationOutcome = 'pass' | 'block' | 'flag';

/** 一条不可变校验记录（字段对齐控制面校验历史页；timestamp 为引擎 now() ISO 字符串）。 */
export interface ValidationRecord {
  /** 校验记录 id（引擎生成，进程内单调递增 vh-<seq>，保证同阶段同次校验多次记录不冲突）。 */
  id: string;
  /** 项目（需求）ID —— 按需求查询的主键。 */
  projectId: string;
  /** 被校验的阶段。 */
  stageId: string;
  /** 该阶段执行链路 traceId（与观测 TraceEvent 对齐，32 位十六进制）。 */
  traceId: string;
  outcome: ValidationOutcome;
  /** 违规明细（pass = 空数组；hook 阻断 = hook 违规；门禁阻断 = L1 errors / L2 violations / L3 标记）。 */
  violations: string[];
  /** 裁决者：门禁 = gateReport.decidedBy（l1/l2/l3/human）；hook 自检 = 'hook'；引擎守卫 = 'system'。 */
  decidedBy: string;
  timestamp: string;
  /** 被校验产物的版本（产物库 head 为准；阻断/无产物时缺省）。 */
  artifactVersion?: string;
}

/** 校验历史仓储接缝（append-only；实现：InMemoryValidationHistory，生产接线 PostgresValidationHistory）。 */
export interface ValidationHistory {
  /** append-only：追加一条校验记录（永不 UPDATE/DELETE）。 */
  append(record: ValidationRecord): Promise<void>;
  /** 按 id 取单条（供详情/导出；不存在 → undefined）。 */
  get(id: string): Promise<ValidationRecord | undefined>;
  /** 按项目（需求）查全部阶段校验记录，**新→旧**（timestamp 降序）；limit/offset 服务端分页。 */
  listByProject(projectId: string, pagination?: { limit?: number; offset?: number }): Promise<ValidationRecord[]>;
  /** 按项目 + 阶段查校验记录，**新→旧**（timestamp 降序）；limit/offset 服务端分页。 */
  listByStage(projectId: string, stageId: string, pagination?: { limit?: number; offset?: number }): Promise<ValidationRecord[]>;
  /** 命中数（分页 total）。 */
  countByProject(projectId: string): Promise<number>;
  countByStage(projectId: string, stageId: string): Promise<number>;
}

/**
 * 内存实现（MVP / 单测 / 无 DB 环境兜底）：Map 存（id → 记录）+ 写入序数组，
 * 重启即失——仅用于语义验证与控制面开发；生产接线用 PostgresValidationHistory
 * （./postgres-validation-history.ts，validation_record 表，Phase 1 去内存化）。
 */
export class InMemoryValidationHistory implements ValidationHistory {
  private readonly records = new Map<string, ValidationRecord>();
  /** append 序（Map 无稳定序，独立记录写入序做同时间戳 tie-break）。 */
  private readonly order: string[] = [];

  async append(record: ValidationRecord): Promise<void> {
    // 深拷贝隔离：调用方后续变更 record/violations 不影响已 append 记录（校验事实不可变）。
    const copy = cloneRecord(record);
    if (!this.records.has(copy.id)) {
      this.order.push(copy.id);
    }
    this.records.set(copy.id, copy);
  }

  async get(id: string): Promise<ValidationRecord | undefined> {
    const record = this.records.get(id);
    return record === undefined ? undefined : cloneRecord(record);
  }

  async listByProject(projectId: string, pagination?: { limit?: number; offset?: number }): Promise<ValidationRecord[]> {
    return this.list({ projectId }, pagination);
  }

  async listByStage(projectId: string, stageId: string, pagination?: { limit?: number; offset?: number }): Promise<ValidationRecord[]> {
    return this.list({ projectId, stageId }, pagination);
  }

  async countByProject(projectId: string): Promise<number> {
    return this.matched({ projectId }).length;
  }

  async countByStage(projectId: string, stageId: string): Promise<number> {
    return this.matched({ projectId, stageId }).length;
  }

  /** 过滤（不分页/不排序）。 */
  private matched(filter: { projectId?: string; stageId?: string }): ValidationRecord[] {
    const out: ValidationRecord[] = [];
    for (const id of this.order) {
      const record = this.records.get(id);
      if (record === undefined) continue;
      if (filter.projectId !== undefined && record.projectId !== filter.projectId) continue;
      if (filter.stageId !== undefined && record.stageId !== filter.stageId) continue;
      out.push(record);
    }
    return out;
  }

  /** 过滤 + 新→旧：timestamp 降序；同时间戳按 append 序倒序（后写入的"更新"，对齐新→旧语义）。 */
  private list(filter: { projectId?: string; stageId?: string }, pagination?: { limit?: number; offset?: number }): ValidationRecord[] {
    const matched: Array<{ record: ValidationRecord; index: number }> = [];
    for (let i = 0; i < this.order.length; i += 1) {
      const record = this.records.get(this.order[i]!);
      if (record === undefined) continue;
      if (filter.projectId !== undefined && record.projectId !== filter.projectId) continue;
      if (filter.stageId !== undefined && record.stageId !== filter.stageId) continue;
      matched.push({ record, index: i });
    }
    matched.sort((a, b) => {
      const byTime = b.record.timestamp.localeCompare(a.record.timestamp);
      return byTime !== 0 ? byTime : b.index - a.index;
    });
    const offset = pagination?.offset ?? 0;
    const end = pagination?.limit !== undefined ? offset + pagination.limit : undefined;
    return matched.slice(offset, end).map(({ record }) => cloneRecord(record));
  }
}

/** 深拷贝：记录字段 + violations 数组隔离（append-only 不可变语义）。 */
function cloneRecord(record: ValidationRecord): ValidationRecord {
  return { ...record, violations: [...record.violations] };
}
