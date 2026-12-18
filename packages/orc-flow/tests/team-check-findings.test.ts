/**
 * ADR-014 D3-3：团队检查项 findings 按 gateMode 采纳。
 * - 非 audit-only（standard/strict/relaxed）→ findings 按阻断采纳（TEAM_CHECK_BLOCKED）；
 * - audit-only → 只记 flag，不阻断（阶段正常 done）；
 * - findings 与 violations 分离：平台 hook 的 violations 仍按 HOOK_POST_BLOCKED 阻断。
 */
import { describe, expect, it } from 'vitest';
import type { FlowTemplate } from '@dlc/contracts';
import { createHarness } from './mocks.js';

const PROJECT = 'team-check-findings-001';

function tpl(mode: 'strict' | 'standard' | 'relaxed' | 'audit-only'): FlowTemplate {
  return {
    id: `dlc/team-check-${mode}`,
    version: 'v1.0.0',
    name: 'team check 测试',
    scope: 'team',
    status: 'active',
    nodes: [
      {
        stageId: 'develop',
        libraryRef: 'develop',
        dependsOn: [],
        optional: false,
        mode: 'ai',
        config: { gates: { mode }, postHooks: ['team:changelog'] },
      },
    ],
  };
}

describe('ADR-014 D3-3 flow-engine findings 按 gateMode 采纳', () => {
  it('standard → findings 按阻断采纳（TEAM_CHECK_BLOCKED）', async () => {
    const t = tpl('standard');
    const h = createHarness({ resolveTemplate: async () => t });
    h.config.templates.set(`${t.id}@${t.version}`, t);
    h.hooks.results.set('post:develop', {
      ok: true,
      violations: [],
      findings: ['team:changelog: 缺少 CHANGELOG 条目'],
    });

    await h.engine.start({ projectId: PROJECT });

    const stage = h.engine.getPipeline(PROJECT).stages['develop'];
    expect(stage?.status).toBe('blocked');
    expect(stage?.failure?.code).toBe('TEAM_CHECK_BLOCKED');
    expect(stage?.failure?.reason).toContain('team:changelog: 缺少 CHANGELOG 条目');
  });

  it('audit-only → 只记 flag，不阻断', async () => {
    const t = tpl('audit-only');
    const h = createHarness({ resolveTemplate: async () => t });
    h.config.templates.set(`${t.id}@${t.version}`, t);
    h.hooks.results.set('post:develop', {
      ok: true,
      violations: [],
      findings: ['team:changelog: 缺少 CHANGELOG 条目'],
    });

    await h.engine.start({ projectId: PROJECT });

    const stage = h.engine.getPipeline(PROJECT).stages['develop'];
    expect(stage?.status).toBe('done');
  });

  it('平台 hook violations 仍按 HOOK_POST_BLOCKED 阻断（与 findings 分离）', async () => {
    const t = tpl('audit-only');
    const h = createHarness({ resolveTemplate: async () => t });
    h.config.templates.set(`${t.id}@${t.version}`, t);
    h.hooks.results.set('post:develop', {
      ok: false,
      violations: ['lint:no-console: 命中 console.log'],
      findings: ['team:changelog: 缺少 CHANGELOG 条目'],
    });

    await h.engine.start({ projectId: PROJECT });

    const stage = h.engine.getPipeline(PROJECT).stages['develop'];
    expect(stage?.status).toBe('blocked');
    expect(stage?.failure?.code).toBe('HOOK_POST_BLOCKED');
  });
});
