/**
 * ADR-014 D3-1：flow-engine 按 StageConfig.promptRef 解析 promptPack 并挂进 StageContext。
 * - 配置了 promptRef + 注入解析器 → executeStage 拿到的 ctx.promptPack 即解析结果；
 * - 未配置 promptRef → ctx 无 promptPack（零行为变化，侧车回落内置模板）；
 * - 配置了 promptRef 但未注入解析器 / 解析失败 → 抛配置错误（不静默回落）。
 */
import { describe, expect, it } from 'vitest';
import type { FlowTemplate } from '@dlc/contracts';
import { createHarness } from './mocks.js';

const PROJECT = 'prompt-pack-001';

function tpl(promptRef?: string): FlowTemplate {
  return {
    id: 'dlc/prompt-pack',
    version: 'v1.0.0',
    name: 'promptPack 测试',
    scope: 'team',
    status: 'active',
    nodes: [
      {
        stageId: 'develop',
        libraryRef: 'develop',
        dependsOn: [],
        optional: false,
        mode: 'ai',
        ...(promptRef !== undefined ? { config: { promptRef } } : {}),
      },
    ],
  };
}

const PACK = {
  systemSkeleton: '平台骨架',
  teamConventions: '团队约定',
  stageTask: '团队阶段任务',
  systemConstraints: '系统约束',
};

describe('ADR-014 D3-1 flow-engine promptRef 解析注入', () => {
  it('promptRef → 解析器 → StageContext.promptPack 下发给 ToolExecutor', async () => {
    const t = tpl('team-develop');
    const seen: Array<[string, string]> = [];
    const h = createHarness({
      resolveTemplate: async () => t,
      resolvePromptPack: async (ref, stageId) => {
        seen.push([ref, stageId]);
        return PACK;
      },
    });
    h.config.templates.set('dlc/prompt-pack@v1.0.0', t);

    await h.engine.start({ projectId: PROJECT });

    expect(seen).toEqual([['team-develop', 'develop']]);
    const call = h.tool.calls.find((c) => c.ctx.stageId === 'develop');
    expect(call?.ctx.promptPack).toEqual(PACK);
  });

  it('未配置 promptRef → ctx.promptPack 缺省（不调用解析器）', async () => {
    const t = tpl();
    let called = false;
    const h = createHarness({
      resolveTemplate: async () => t,
      resolvePromptPack: async () => {
        called = true;
        return PACK;
      },
    });
    h.config.templates.set('dlc/prompt-pack@v1.0.0', t);

    await h.engine.start({ projectId: PROJECT });

    expect(called).toBe(false);
    const call = h.tool.calls.find((c) => c.ctx.stageId === 'develop');
    expect(call?.ctx.promptPack).toBeUndefined();
  });

  it('配置了 promptRef 但未注入解析器 → 抛配置错误（不静默回落内置模板）', async () => {
    const t = tpl('team-develop');
    const h = createHarness({ resolveTemplate: async () => t });
    h.config.templates.set('dlc/prompt-pack@v1.0.0', t);

    await expect(h.engine.start({ projectId: PROJECT })).rejects.toThrow(/resolvePromptPack/);
    expect(h.tool.calls.some((c) => c.ctx.stageId === 'develop')).toBe(false);
  });

  it('解析器抛错（模板不存在/引用平台模板）→ 透出明确错误，不执行阶段', async () => {
    const t = tpl('baseline:develop:standard');
    const h = createHarness({
      resolveTemplate: async () => t,
      resolvePromptPack: async () => {
        throw new Error("不允许直接引用平台模板 'baseline:develop:standard'");
      },
    });
    h.config.templates.set('dlc/prompt-pack@v1.0.0', t);

    await expect(h.engine.start({ projectId: PROJECT })).rejects.toThrow(
      /promptRef='baseline:develop:standard' 解析失败.*不允许直接引用平台模板/,
    );
    expect(h.tool.calls.some((c) => c.ctx.stageId === 'develop')).toBe(false);
  });
});
