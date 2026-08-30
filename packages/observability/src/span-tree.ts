/**
 * M-XCUT-01 观测横切 — span 树构建器（接缝设计 v0.3 契约#5）
 *
 * 结构（trace 根 → stage → gate/human-gate → tool-call）：
 * ```
 * trace span（合成根，无对应事件）
 *  └─ stage span（stage-start 开 / stage-end 关，parent=trace）
 *       ├─ gate span（L1/L2/L3 门禁事件，parent=stage）
 *       └─ human-gate span（等待/决策事件，parent=stage）
 *            └─ tool-call span（工具调用细节，parent=human-gate / stage）
 * ```
 *
 * 语义约定：
 * - 事件按 append-only 流到达，**parent 必须先于 child**（stage-start 先于其 gate/tool-call）。
 * - spanId 在同一 trace 内唯一（重复 → SpanTreeError）。
 * - parentSpanId 必须引用本 trace 内已存在的 span（未知父 → SpanTreeError）。
 * - 无 parentSpanId 的事件挂到合成 trace 根（stage 根级）。
 * - 严格层级校验（strictHierarchy，默认开）：gate/human-gate 的父必须是 stage；
 *   tool-call 的父必须是 stage/gate/human-gate；stage-end 可挂在对应 stage-start 下。
 *
 * 观测是旁路：ObservabilityImpl 内部用本构建器校验，违规只记 diagnostics、
 * 事件仍然落 JSONL 事实文件（计数权威源不因树结构问题丢事件）。
 */
import type { TraceEvent } from '@dlc/contracts';

/** span 层级（对应设计文档 spanType，由 TraceEvent.type 派生；'trace' 为合成根） */
export type SpanKind = 'trace' | 'stage' | 'gate' | 'human-gate' | 'tool-call';

/** 事件可派生的层级（不含合成 trace 根） */
export type EventSpanKind = Exclude<SpanKind, 'trace'>;

export interface SpanNode {
  /** 本节点对应的事件；合成 trace 根为 null */
  event: TraceEvent | null;
  kind: SpanKind;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  /** 树深度：合成根 0，stage 1，gate/human-gate 2，tool-call 3 */
  depth: number;
  children: SpanNode[];
}

export interface SpanTree {
  traceId: string;
  /** 合成 trace 根（kind='trace'，event=null） */
  root: SpanNode;
  /** 全部真实事件节点（插入序） */
  nodes: SpanNode[];
  /** 按 spanId 查询节点 */
  get(spanId: string): SpanNode | undefined;
}

export class SpanTreeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpanTreeError';
  }
}

/** 由事件 type 派生 span 层级 */
export function kindOfEvent(type: TraceEvent['type']): EventSpanKind {
  // TODO(seams): 设计文档 v0.3 契约#5 的 TraceEvent 带 spanType（'trace'|'stage'|'gate'|'human-gate'|'tool-call'），
  // 生成类型只有 type + parentSpanId、无 'trace' 类型事件。本实现由 type 派生层级、trace 根为合成节点；
  // 若集成阶段需要显式 trace 根事件（spanType='trace'），需在 contracts 侧补类型/枚举，勿改本包硬编码。
  switch (type) {
    case 'stage-start':
    case 'stage-end':
      return 'stage';
    case 'gate':
      return 'gate';
    case 'human-gate':
    case 'back-to-spec':
      return 'human-gate';
    case 'tool-call':
      return 'tool-call';
  }
}

export interface SpanTreeBuilderOptions {
  /**
   * 严格层级校验（默认 true）：gate/human-gate 父必须是 stage、tool-call 父
   * 必须是 stage/gate/human-gate。关闭后仅校验 parent 存在 + spanId 唯一。
   */
  strictHierarchy?: boolean;
}

export class SpanTreeBuilder {
  private readonly strictHierarchy: boolean;
  /** traceId → spanId → 节点 */
  private readonly byId = new Map<string, Map<string, SpanNode>>();
  /** traceId → 根级节点（无 parentSpanId 的事件） */
  private readonly roots = new Map<string, SpanNode[]>();
  /** 已见 (traceId, spanId) 集合，防重复 */
  private readonly seen = new Set<string>();

  constructor(options: SpanTreeBuilderOptions = {}) {
    this.strictHierarchy = options.strictHierarchy ?? true;
  }

  /** 增量插入一个事件；parent 存在性 / spanId 唯一 / 层级违规抛 SpanTreeError */
  add(event: TraceEvent): SpanNode {
    const key = `${event.traceId}\u0000${event.spanId}`;
    if (this.seen.has(key)) {
      throw new SpanTreeError(
        `duplicate spanId '${event.spanId}' in trace '${event.traceId}'`,
      );
    }
    this.seen.add(key);

    const parent = event.parentSpanId
      ? this.byId.get(event.traceId)?.get(event.parentSpanId)
      : undefined;
    if (event.parentSpanId && !parent) {
      throw new SpanTreeError(
        `parent span '${event.parentSpanId}' not found for span '${event.spanId}' in trace '${event.traceId}'`,
      );
    }
    if (this.strictHierarchy) this.assertHierarchy(event, parent);

    const kind = kindOfEvent(event.type);
    const node: SpanNode = {
      event,
      kind,
      traceId: event.traceId,
      spanId: event.spanId,
      parentSpanId: event.parentSpanId,
      depth: parent ? parent.depth + 1 : 1,
      children: [],
    };

    let map = this.byId.get(event.traceId);
    if (!map) {
      map = new Map();
      this.byId.set(event.traceId, map);
    }
    map.set(event.spanId, node);

    if (parent) {
      parent.children.push(node);
    } else {
      let roots = this.roots.get(event.traceId);
      if (!roots) {
        roots = [];
        this.roots.set(event.traceId, roots);
      }
      roots.push(node);
    }
    return node;
  }

  /** 以给定事件序列（重新）构建树：先清空内部状态，再逐条 add */
  build(events: TraceEvent[], traceId?: string): SpanTree {
    this.reset();
    for (const event of events) this.add(event);
    const id = traceId ?? events[0]?.traceId;
    if (!id) {
      throw new SpanTreeError('cannot build a span tree from an empty event list without traceId');
    }
    return this.treeFor(id);
  }

  /** 取某 trace 当前已装配的树 */
  treeFor(traceId: string): SpanTree {
    const root: SpanNode = {
      event: null,
      kind: 'trace',
      traceId,
      spanId: `${traceId}:root`,
      depth: 0,
      children: this.roots.get(traceId) ?? [],
    };
    const nodes = [...(this.byId.get(traceId)?.values() ?? [])];
    return {
      traceId,
      root,
      nodes,
      get: (spanId: string) => this.byId.get(traceId)?.get(spanId),
    };
  }

  /** 清空全部内部状态（复用构建器） */
  reset(): void {
    this.byId.clear();
    this.roots.clear();
    this.seen.clear();
  }

  private assertHierarchy(event: TraceEvent, parent: SpanNode | undefined): void {
    if (!parent) return; // 无父 → 挂合成 trace 根，宽松放行
    const childKind = kindOfEvent(event.type);
    const parentKind = parent.kind;
    const allowed: ReadonlySet<SpanKind> =
      childKind === 'gate' || childKind === 'human-gate'
        ? new Set<SpanKind>(['stage'])
        : childKind === 'tool-call'
          ? new Set<SpanKind>(['stage', 'gate', 'human-gate'])
          : new Set<SpanKind>(['stage']);
    if (!allowed.has(parentKind)) {
      throw new SpanTreeError(
        `invalid hierarchy: ${childKind} span '${event.spanId}' cannot be child of ${parentKind} span '${event.parentSpanId}'`,
      );
    }
  }
}
