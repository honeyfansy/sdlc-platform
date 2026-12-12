/**
 * span 树构建：层级组织 + 父子校验（坏 parent / 重复 spanId / 层级违规报错）
 */
import { describe, expect, it } from 'vitest';
import type { TraceEvent } from '@dlc/contracts';
import { SpanTreeBuilder, SpanTreeError, SpanTreeSkipped, kindOfEvent } from '../src/index.js';

const TS = '2025-03-14T10:00:00.000Z';

function ev(over: Partial<TraceEvent> & { spanId: string }): TraceEvent {
  return { traceId: 'tr-1', type: 'stage-start', timestamp: TS, ...over };
}

/** 标准事件流：stage-start → gate → human-gate → tool-call → stage-end */
function sampleEvents(): TraceEvent[] {
  return [
    ev({ spanId: 'stage-1', type: 'stage-start', stageId: 'requirement' }),
    ev({ spanId: 'gate-1', type: 'gate', parentSpanId: 'stage-1', stageId: 'requirement', status: 'PASS' }),
    ev({ spanId: 'hg-1', type: 'human-gate', parentSpanId: 'stage-1', stageId: 'requirement', status: 'APPROVED' }),
    ev({ spanId: 'tc-1', type: 'tool-call', parentSpanId: 'hg-1', stageId: 'requirement' }),
    ev({ spanId: 'stage-1-end', type: 'stage-end', parentSpanId: 'stage-1', stageId: 'requirement', status: 'SUCCESS' }),
  ];
}

describe('SpanTreeBuilder', () => {
  it('按 trace→stage→gate/human-gate→tool-call 组织层级（深度 + 父子链）', () => {
    const tree = new SpanTreeBuilder().build(sampleEvents(), 'tr-1');

    expect(tree.root.kind).toBe('trace');
    expect(tree.root.depth).toBe(0);

    const stage = tree.get('stage-1');
    expect(stage).toBeDefined();
    expect(stage!.kind).toBe('stage');
    expect(stage!.depth).toBe(1);
    expect(tree.root.children).toContain(stage);

    const gate = tree.get('gate-1');
    expect(gate!.kind).toBe('gate');
    expect(gate!.depth).toBe(2);
    expect(stage!.children).toContain(gate);

    const hg = tree.get('hg-1');
    expect(hg!.kind).toBe('human-gate');
    expect(hg!.depth).toBe(2);

    const tc = tree.get('tc-1');
    expect(tc!.kind).toBe('tool-call');
    expect(tc!.depth).toBe(3);
    expect(hg!.children).toContain(tc);
  });

  it('stage-end 挂在对应 stage-start 下（stage 父子）', () => {
    const tree = new SpanTreeBuilder().build(sampleEvents(), 'tr-1');
    const end = tree.get('stage-1-end');
    expect(end!.parentSpanId).toBe('stage-1');
    expect(tree.get('stage-1')!.children).toContain(end);
  });

  it('多个根级 stage 都挂到合成 trace 根（按到达序）', () => {
    const tree = new SpanTreeBuilder().build(
      [
        ev({ spanId: 'a', type: 'stage-start', stageId: 'requirement' }),
        ev({ spanId: 'b', type: 'stage-start', stageId: 'architecture' }),
      ],
      'tr-1',
    );
    expect(tree.root.children.map((n) => n.spanId)).toEqual(['a', 'b']);
  });

  it('重复 spanId → SpanTreeError', () => {
    const b = new SpanTreeBuilder();
    b.add(ev({ spanId: 'dup', type: 'stage-start', stageId: 'requirement' }));
    expect(() => b.add(ev({ spanId: 'dup', type: 'stage-end', stageId: 'requirement' }))).toThrow(SpanTreeError);
  });

  it('坏 parent（引用不存在的 span）→ SpanTreeError', () => {
    const b = new SpanTreeBuilder();
    expect(() =>
      b.add(ev({ spanId: 'x', type: 'tool-call', parentSpanId: 'ghost', stageId: 'requirement' })),
    ).toThrow(/parent span 'ghost' not found/);
  });

  it('parent 后到（child 先于 parent 到达）→ SpanTreeError（append-only 序）', () => {
    const b = new SpanTreeBuilder();
    expect(() => b.add(ev({ spanId: 'tc', type: 'tool-call', parentSpanId: 'stage-1' }))).toThrow(
      SpanTreeError,
    );
  });

  it('严格层级：gate 不能挂 gate 下；tool-call 不能挂 tool-call 下', () => {
    const b = new SpanTreeBuilder();
    b.add(ev({ spanId: 'stage-1', type: 'stage-start', stageId: 'requirement' }));
    b.add(ev({ spanId: 'gate-1', type: 'gate', parentSpanId: 'stage-1' }));
    expect(() =>
      b.add(ev({ spanId: 'gate-2', type: 'gate', parentSpanId: 'gate-1' })),
    ).toThrow(/invalid hierarchy/);

    const b2 = new SpanTreeBuilder();
    b2.add(ev({ spanId: 'stage-1', type: 'stage-start', stageId: 'requirement' }));
    b2.add(ev({ spanId: 'tc-1', type: 'tool-call', parentSpanId: 'stage-1' }));
    expect(() =>
      b2.add(ev({ spanId: 'tc-2', type: 'tool-call', parentSpanId: 'tc-1' })),
    ).toThrow(/invalid hierarchy/);
  });

  it('strictHierarchy:false 时仅校验 parent 存在 + spanId 唯一，层级违规放行', () => {
    const b = new SpanTreeBuilder({ strictHierarchy: false });
    b.add(ev({ spanId: 'stage-1', type: 'stage-start', stageId: 'requirement' }));
    b.add(ev({ spanId: 'gate-1', type: 'gate', parentSpanId: 'stage-1' }));
    expect(() => b.add(ev({ spanId: 'gate-2', type: 'gate', parentSpanId: 'gate-1' }))).not.toThrow();
    expect(b.treeFor('tr-1').get('gate-2')!.depth).toBe(3);
  });

  it('build() 空事件列表且无 traceId → SpanTreeError', () => {
    expect(() => new SpanTreeBuilder().build([])).toThrow(SpanTreeError);
  });

  it('kindOfEvent 派生层级', () => {
    expect(kindOfEvent('stage-start')).toBe('stage');
    expect(kindOfEvent('stage-end')).toBe('stage');
    expect(kindOfEvent('gate')).toBe('gate');
    expect(kindOfEvent('human-gate')).toBe('human-gate');
    expect(kindOfEvent('tool-call')).toBe('tool-call');
  });

  // ADR-012 D3：五族事件 + 旧六类别名
  it('kindOfEvent 映射新事件族（ADR-012 D3）', () => {
    expect(kindOfEvent('trace')).toBe('trace');
    expect(kindOfEvent('lifecycle')).toBe('stage');
    expect(kindOfEvent('decision')).toBe('gate');
    expect(kindOfEvent('step')).toBe('tool-call');
    expect(kindOfEvent('progress')).toBeNull();
  });

  it('显式 trace 根事件入树，作为 trace 身份的最新载体（无父）', () => {
    const tree = new SpanTreeBuilder().build(
      [
        ev({ spanId: 'run-1', type: 'trace', runId: 'run-x' }),
        ev({ spanId: 'life-1', type: 'lifecycle', parentSpanId: 'run-1', status: 'in-progress' }),
        ev({ spanId: 'dec-1', type: 'decision', parentSpanId: 'life-1', status: 'PASS' }),
        ev({ spanId: 'step-1', type: 'step', parentSpanId: 'dec-1', seq: 1 }),
      ],
      'tr-1',
    );

    expect(tree.get('run-1')?.kind).toBe('trace');
    expect(tree.get('run-1')?.depth).toBe(0); // 显式根直接充当根
    expect(tree.root.spanId).toBe('run-1');
    expect(tree.get('life-1')?.kind).toBe('stage');
    expect(tree.get('step-1')?.kind).toBe('tool-call');
    expect(tree.get('step-1')?.depth).toBe(3);
  });

  it('trace 根事件带父 → SpanTreeError（根必须无父）', () => {
    const b = new SpanTreeBuilder();
    b.add(ev({ spanId: 'stage-1', type: 'stage-start' }));
    expect(() => b.add(ev({ spanId: 'run-1', type: 'trace', parentSpanId: 'stage-1' }))).toThrow(
      SpanTreeError,
    );
  });

  it('显式 trace 事件充当树根（取代合成根），深度整体上移一位', () => {
    const tree = new SpanTreeBuilder().build(
      [
        ev({ spanId: 'run-1', type: 'trace' }),
        ev({ spanId: 'life-1', type: 'lifecycle', parentSpanId: 'run-1' }),
      ],
      'tr-1',
    );
    expect(tree.root.spanId).toBe('run-1');
    expect(tree.root.depth).toBe(0);
    expect(tree.get('life-1')?.depth).toBe(1);
  });

  it('无显式根时仍用合成根（兼容旧事件流）', () => {
    const tree = new SpanTreeBuilder().build(sampleEvents(), 'tr-1');
    expect(tree.root.spanId).toBe('tr-1:root');
    expect(tree.root.event).toBeNull();
  });

  it('progress 事件不进树（SpanTreeSkipped），但不影响同 trace 其它事件', () => {
    const b = new SpanTreeBuilder();
    b.add(ev({ spanId: 'stage-1', type: 'stage-start' }));
    expect(() => b.add(ev({ spanId: 'hb-1', type: 'progress', parentSpanId: 'stage-1', seq: 2 }))).toThrow(
      SpanTreeSkipped,
    );
    const tree = b.treeFor('tr-1');
    expect(tree.get('hb-1')).toBeUndefined();
    expect(tree.get('stage-1')).toBeDefined();
  });
});
