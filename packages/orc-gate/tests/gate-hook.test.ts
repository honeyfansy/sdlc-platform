/**
 * 门禁 hook 化（缺口③）单元测试：gate:l1 / gate:l2 / gate:l3 的 run 对合法/非法输入返回正确
 * ok/violations；phase 可指定 pre/post（可组装：查前一阶段挂 prev hook）。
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
    'based_on: {"req":"REQ-001"}',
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
    based_on: { req: 'REQ-001', arch: 'ADR-003' },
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
    const r = await l1().run({ stageId: 'req', artifacts: LEGAL_TEXT });
    expect(r.ok).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it('缺少 metaHeader 字段 → 违规（可阻断），逐字段列出', async () => {
    const r = await l1().run({ stageId: 'req', artifacts: ['coverage: 62%'] });
    expect(r.ok).toBe(false);
    for (const key of ['type', 'stage', 'generated_at', 'contractVersion']) {
      expect(r.violations.join(';')).toMatch(key);
    }
  });

  it('contractVersion 与当前契约不兼容（v2）→ 违规（G-12）', async () => {
    const text = 'type: req-doc\nstage: requirements\ngenerated_at: 2026-08-29T10:00:00Z\ncontractVersion: v2';
    const r = await l1().run({ stageId: 'req', artifacts: [text] });
    expect(r.ok).toBe(false);
    expect(r.violations.join(';')).toMatch(/不兼容/);
  });

  it('generated_at 非法 date-time → 违规', async () => {
    const text = 'type: req-doc\nstage: requirements\ngenerated_at: 2026-08-29\ncontractVersion: 1.0.0';
    const r = await l1().run({ stageId: 'req', artifacts: [text] });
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
      stage: 'req',
      metaHeader: {
        type: 'req-doc',
        stage: 'req',
        generated_at: '2026-08-29T10:00:00Z',
        contractVersion: '1.0.0',
        based_on: { req: 'REQ-001' },
      },
    });
    const r = await l1().run({ stageId: 'req', artifacts: [broken] });
    expect(r.ok).toBe(false);
    expect(r.violations.join(';')).toMatch(/checksum/);
  });
});

describe('gate:l2 — L2 规则（string[] 级可判定子集）', () => {
  const l2 = (opts: Parameters<typeof createGateHooks>[0] = {}): GateHook => createGateHooks(opts)[1]!;

  it('默认规则 git-engineering-completeness：repo+branch 齐备 → ok=true', async () => {
    const r = await l2().run({ stageId: 'dev', artifacts: LEGAL_TEXT });
    expect(r.ok).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it('默认规则：缺 repo/branch/架构 schema 声明 → 违规（可阻断）', async () => {
    const r = await l2().run({ stageId: 'dev', artifacts: ['type: req-doc\nstage: requirements'] });
    expect(r.ok).toBe(false);
    expect(r.violations.join(';')).toMatch(/架构 schema 声明/);
  });

  it('required-artifact-types 规则：缺少必需类型 → 违规', async () => {
    const hook = l2({ l2: { rules: ['required-artifact-types:req-doc,arch-doc'] } });
    const r = await hook.run({ stageId: 'dev', artifacts: ['type: req-doc\nstage: requirements'] });
    expect(r.ok).toBe(false);
    expect(r.violations.join(';')).toMatch(/arch-doc/);
  });

  it('required-artifact-types 规则：类型齐备 → ok=true', async () => {
    const hook = l2({ l2: { rules: ['required-artifact-types:req-doc'] } });
    const r = await hook.run({ stageId: 'dev', artifacts: ['type: req-doc\nstage: requirements'] });
    expect(r.ok).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it('JSON 架构 schema 产物（repo/branch 顶层字段）→ git 完整', async () => {
    const json = JSON.stringify({ projectId: 'p1', repo: 'git@github.com:dlc/demo.git', branch: 'main' });
    const r = await l2().run({ stageId: 'dev', artifacts: [json] });
    expect(r.ok).toBe(true);
  });

  it('未知 L2 规则 → 违规（只严不松，拒绝静默降严）', async () => {
    const hook = l2({ l2: { rules: ['no-such-rule'] } });
    const r = await hook.run({ stageId: 'dev', artifacts: LEGAL_TEXT });
    expect(r.ok).toBe(false);
    expect(r.violations.join(';')).toMatch(/未知 L2 规则/);
  });
});

describe('gate:l3 — L3 评估（只标记不阻断）', () => {
  const l3 = (): GateHook => gateHooks[2]!;

  it('干净产物（metaHeader 完整 + based_on 登记）→ 不 flag，ok=true 无违规', async () => {
    const r = await l3().run({ stageId: 'dev', artifacts: LEGAL_TEXT });
    expect(r.ok).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it('缺 metaHeader/based_on → flag（violations 标记风险）但 ok 保持 true（不阻断）', async () => {
    const r = await l3().run({ stageId: 'dev', artifacts: ['plain text doc without header'] });
    expect(r.ok).toBe(true); // L3 只标记不阻断
    expect(r.violations.length).toBeGreaterThan(0);
    expect(r.violations.join(';')).toMatch(/gate:l3/);
  });

  it('based_on 值疑似密钥形态 → flag（hardcoded-secret 规则命中）', async () => {
    const text = [
      'type: req-doc',
      'stage: requirements',
      'generated_at: 2026-08-29T10:00:00Z',
      'contractVersion: 1.0.0',
      'based_on: {"token":"sk-live-abc123"}',
    ].join('\n');
    const r = await l3().run({ stageId: 'req', artifacts: [text] });
    expect(r.ok).toBe(true);
    expect(r.violations.join(';')).toMatch(/hardcoded-secret/);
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
    const ok = await hooks[0]!.run({ stageId: 'dev', artifacts: LEGAL_TEXT });
    const bad = await hooks[0]!.run({ stageId: 'dev', artifacts: ['no header'] });
    expect(ok.ok).toBe(true);
    expect(bad.ok).toBe(false);
  });
});
