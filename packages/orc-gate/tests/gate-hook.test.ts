/**
 * 门禁 hook 化（缺口③）单元测试：gate:l1 / gate:l2 / gate:l3 的 run 对合法/非法输入返回正确
 * ok/violations；phase 可指定 pre/post（可组装：查前一阶段挂 prev hook）。
 * gate:l3 为 LLM 标志门禁（任务 #15）：命中风险写入独立 flags 通道，violations 恒空 ——
 * flag 不进 runHooks 阻断聚合，与 gate:l1/l2 同挂时只有 l1/l2 违规阻断。
 */

import { describe, expect, it } from 'vitest';
import {
  GATE_L1_HOOK_ID,
  GATE_L2_HOOK_ID,
  GATE_L3_HOOK_ID,
  createGateHooks,
  gateHooks,
} from '../src/index.js';
import type { GateHook } from '../src/index.js';

/** 合法文本产物：完整 metaHeader（type/stage/generated_at/contractVersion）+ based_on + git 信息 */
const LEGAL_TEXT = [
  [
    'type: req-doc',
    'stage: requirements',
    'generated_at: 2026-08-29T10:00:00Z',
    'contractVersion: 1.0.0',
    'based_on: {"requirement":"REQ-001"}',
    'repo: git@github.com:dlc/demo.git',
    'branch: main',
  ].join('\n'),
];

/** 合法 JSON 产物（完整 ArtifactRef 形状，含 checksum/metaHeader） */
const LEGAL_JSON = JSON.stringify({
  artifactId: 'art-0001',
  type: 'test-case',
  stage: 'test-case',
  version: 'v1',
  uri: 'file:///artifacts/art-0001.json',
  checksum: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  metaHeader: {
    type: 'test-case',
    stage: 'test-case',
    generated_at: '2026-08-29T10:00:00Z',
    contractVersion: '1.0.0',
    based_on: { requirement: 'REQ-001', architecture: 'ADR-003' },
  },
});

describe('gateHooks 默认实例 — id/phase 结构', () => {
  it('三个 hook id 依次为 gate:l1 / gate:l2 / gate:l3', () => {
    expect(gateHooks.map((h) => h.id)).toEqual([GATE_L1_HOOK_ID, GATE_L2_HOOK_ID, GATE_L3_HOOK_ID]);
  });

  it('phase 默认全部为 post', () => {
    for (const h of gateHooks) expect(h.phase).toBe('post');
  });
});

describe('gate:l1 — L1 metaHeader 校验（string[] 级）', () => {
  const l1 = (): GateHook => gateHooks[0]!;

  it('合法文本产物（含 type/stage/generated_at/contractVersion 字样）→ ok=true 无违规', async () => {
    const r = await l1().run({ stageId: 'requirement', artifacts: LEGAL_TEXT });
    expect(r.ok).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it('缺少 metaHeader 字段 → 违规（可阻断），逐字段列出', async () => {
    const r = await l1().run({ stageId: 'requirement', artifacts: ['coverage: 62%'] });
    expect(r.ok).toBe(false);
    for (const key of ['type', 'stage', 'generated_at', 'contractVersion']) {
      expect(r.violations.join(';')).toMatch(key);
    }
  });

  it('contractVersion 与当前契约不兼容（v2）→ 违规（G-12）', async () => {
    const text = 'type: req-doc\nstage: requirements\ngenerated_at: 2026-08-29T10:00:00Z\ncontractVersion: v2';
    const r = await l1().run({ stageId: 'requirement', artifacts: [text] });
    expect(r.ok).toBe(false);
    expect(r.violations.join(';')).toMatch(/不兼容/);
  });

  it('generated_at 非法 date-time → 违规', async () => {
    const text = 'type: req-doc\nstage: requirements\ngenerated_at: 2026-08-29\ncontractVersion: 1.0.0';
    const r = await l1().run({ stageId: 'requirement', artifacts: [text] });
    expect(r.ok).toBe(false);
    expect(r.violations.join(';')).toMatch(/generated_at/);
  });

  it('JSON 产物 → 复用 runL1 深校验：合法 ArtifactRef 通过', async () => {
    const r = await l1().run({ stageId: 'test-case', artifacts: [LEGAL_JSON] });
    expect(r.ok).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it('JSON 产物缺 checksum → 复用 runL1 判定违规（只严不松）', async () => {
    const broken = JSON.stringify({
      artifactId: 'a1',
      type: 'req-doc',
      stage: 'requirement',
      metaHeader: {
        type: 'req-doc',
        stage: 'requirement',
        generated_at: '2026-08-29T10:00:00Z',
        contractVersion: '1.0.0',
        based_on: { requirement: 'REQ-001' },
      },
    });
    const r = await l1().run({ stageId: 'requirement', artifacts: [broken] });
    expect(r.ok).toBe(false);
    expect(r.violations.join(';')).toMatch(/checksum/);
  });
});

describe('gate:l2 — L2 规则（string[] 级可判定子集）', () => {
  const l2 = (opts: Parameters<typeof createGateHooks>[0] = {}): GateHook => createGateHooks(opts)[1]!;

  it('默认规则 git-engineering-completeness：repo+branch 齐备 → ok=true', async () => {
    const r = await l2().run({ stageId: 'develop', artifacts: LEGAL_TEXT });
    expect(r.ok).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it('默认规则：缺 repo/branch/架构 schema 声明 → 违规（可阻断）', async () => {
    const r = await l2().run({ stageId: 'develop', artifacts: ['type: req-doc\nstage: requirements'] });
    expect(r.ok).toBe(false);
    expect(r.violations.join(';')).toMatch(/架构 schema 声明/);
  });

  it('required-artifact-types 规则：缺少必需类型 → 违规', async () => {
    const hook = l2({ l2: { rules: ['required-artifact-types:req-doc,arch-doc'] } });
    const r = await hook.run({ stageId: 'develop', artifacts: ['type: req-doc\nstage: requirements'] });
    expect(r.ok).toBe(false);
    expect(r.violations.join(';')).toMatch(/arch-doc/);
  });

  it('required-artifact-types 规则：类型齐备 → ok=true', async () => {
    const hook = l2({ l2: { rules: ['required-artifact-types:req-doc'] } });
    const r = await hook.run({ stageId: 'develop', artifacts: ['type: req-doc\nstage: requirements'] });
    expect(r.ok).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it('JSON 架构 schema 产物（repo/branch 顶层字段）→ git 完整', async () => {
    const json = JSON.stringify({ projectId: 'p1', repo: 'git@github.com:dlc/demo.git', branch: 'main' });
    const r = await l2().run({ stageId: 'develop', artifacts: [json] });
    expect(r.ok).toBe(true);
  });

  it('未知 L2 规则 → 违规（只严不松，拒绝静默降严）', async () => {
    const hook = l2({ l2: { rules: ['no-such-rule'] } });
    const r = await hook.run({ stageId: 'develop', artifacts: LEGAL_TEXT });
    expect(r.ok).toBe(false);
    expect(r.violations.join(';')).toMatch(/未知 L2 规则/);
  });
});

describe('gate:l3 — L3 评估（只标记不阻断，flag 不进阻断聚合）', () => {
  const l3 = (): GateHook => gateHooks[2]!;

  it('干净产物（metaHeader 完整 + based_on 登记）→ 不 flag，ok=true、violations 空、flags 空', async () => {
    const r = await l3().run({ stageId: 'develop', artifacts: LEGAL_TEXT });
    expect(r.ok).toBe(true);
    expect(r.violations).toEqual([]);
    expect(r.flags).toEqual([]); // L3 flag 通道恒定返回（空 = 无风险标记）
  });

  it('缺 metaHeader/based_on → flag（风险写进 flags）但 ok 恒 true + violations 恒空（不进阻断聚合）', async () => {
    const r = await l3().run({ stageId: 'develop', artifacts: ['plain text doc without header'] });
    expect(r.ok).toBe(true); // L3 只标记不阻断
    expect(r.violations).toEqual([]); // 任务 #15：L3 flag 不进 violations → 不误计入阻断聚合
    expect(r.flags?.length).toBeGreaterThan(0);
    expect(r.flags!.join(';')).toMatch(/gate:l3/);
  });

  it('based_on 值疑似密钥形态 → flag（hardcoded-secret 规则命中，进 flags 不进 violations）', async () => {
    const text = [
      'type: req-doc',
      'stage: requirements',
      'generated_at: 2026-08-29T10:00:00Z',
      'contractVersion: 1.0.0',
      'based_on: {"token":"sk-live-abc123"}',
    ].join('\n');
    const r = await l3().run({ stageId: 'requirement', artifacts: [text] });
    expect(r.ok).toBe(true);
    expect(r.violations).toEqual([]);
    expect(r.flags!.join(';')).toMatch(/hardcoded-secret/);
  });
});

describe('gate:l3 flag 不进阻断聚合（任务 #15：与 gate:l1/l2 同挂只阻断 l1/l2 违规）', () => {
  // 模拟 plugin-runtime DefaultHookRuntime.runHooks 的聚合语义：只读 ok/violations，
  // 「violations 非空 → 整体 ok=false」（可阻断）。gate:l3 的 flags 不在聚合面内。
  async function runHooksLike(hooks: GateHook[], input: { stageId: string; artifacts: string[] }) {
    const violations: string[] = [];
    for (const hook of hooks) {
      const result = await hook.run(input);
      violations.push(...result.violations);
    }
    return { ok: violations.length === 0, violations };
  }

  it('gate:l3 单独命中风险 → 聚合 ok=true（flag 不阻断流转）', async () => {
    const r = await runHooksLike([gateHooks[2]!], { stageId: 'develop', artifacts: ['plain text doc without header'] });
    expect(r.ok).toBe(true); // L3 flag 未进 violations → 不误阻断
    expect(r.violations).toEqual([]);
  });

  it('gate:l1/l2 违规 + gate:l3 命中风险同挂 → 聚合 ok=false，violations 只含 l1/l2（不含 gate:l3）', async () => {
    const r = await runHooksLike(gateHooks, { stageId: 'develop', artifacts: ['no header at all'] });
    expect(r.ok).toBe(false); // 阻断仅来自 l1/l2 违规
    expect(r.violations.some((v) => v.startsWith('gate:l3'))).toBe(false); // L3 flag 不进阻断聚合
    expect(r.violations.some((v) => v.startsWith('gate:l1'))).toBe(true);
    expect(r.violations.some((v) => v.startsWith('gate:l2'))).toBe(true);
  });

  it('gate:l3 直接 run 恒 ok=true + violations 空，风险只在独立 flags 通道', async () => {
    const r = await gateHooks[2]!.run({ stageId: 'develop', artifacts: ['plain text doc without header'] });
    expect(r.ok).toBe(true);
    expect(r.violations).toEqual([]);
    expect(r.flags?.length).toBeGreaterThan(0);
    expect(r.flags![0]).toMatch(/gate:l3/);
  });

  it('结构等价：GateHook[] 可赋给 plugin-runtime StageHook 结构（run 返回含可选 flags 仍兼容）', () => {
    // plugin-runtime hook-runtime 的 StageHook 结构（本地声明，AT-1 不 import）：
    // 编译期验证 GateHook 是 StageHook 的子类型 → provider 处直接赋给 StageHook[] 不受影响。
    type StageHookLike = {
      id: string;
      phase: 'pre' | 'post';
      run(input: { stageId: string; artifacts: string[]; source?: string }): Promise<{
        ok: boolean;
        violations: string[];
      }>;
    };
    const stageHooks: StageHookLike[] = gateHooks; // 赋值成功即结构等价成立
    expect(stageHooks).toHaveLength(3);
  });
});

describe('phase 可指定 pre/post（组装：查前一阶段挂 prev hook）', () => {
  it('构造时指定 l2 phase=pre → gate:l2 作 prev hook，其余仍 post', () => {
    const hooks = createGateHooks({ l2: { phase: 'pre' } });
    expect(hooks[0]!.phase).toBe('post');
    expect(hooks[1]!.phase).toBe('pre');
    expect(hooks[2]!.phase).toBe('post');
  });

  it('三层全部指定 pre → 全部 phase=pre（可整体作前置门禁）', () => {
    const hooks = createGateHooks({ l1: { phase: 'pre' }, l2: { phase: 'pre' }, l3: { phase: 'pre' } });
    for (const h of hooks) expect(h.phase).toBe('pre');
  });

  it('pre 挂载下 run 同样工作（查前一阶段：验证上游产物 metaHeader）', async () => {
    const hooks = createGateHooks({ l1: { phase: 'pre' } });
    const ok = await hooks[0]!.run({ stageId: 'develop', artifacts: LEGAL_TEXT });
    const bad = await hooks[0]!.run({ stageId: 'develop', artifacts: ['no header'] });
    expect(ok.ok).toBe(true);
    expect(bad.ok).toBe(false);
  });
});
