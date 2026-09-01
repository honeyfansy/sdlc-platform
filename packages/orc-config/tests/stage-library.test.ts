/**
 * F-1000a 阶段库：10 预置阶段，各自带默认产物类型/门禁默认/人工把关默认/提示词默认。
 * E2：code-review/develop 节点带可配置打回/回退上限（reworkLimits）+ createReworkLimitsResolver 工厂。
 */
import { describe, it, expect } from 'vitest';
import {
  STAGE_LIBRARY,
  STAGE_LIBRARY_IDS,
  createReworkLimitsResolver,
  getDefaultGlobalTemplate,
} from '../src/stage-library.js';
import { validateFlowTemplate } from '../src/validator.js';

describe('F-1000a 阶段库（10 预置阶段）', () => {
  it('恰好 10 个预置阶段（code-review 为阶段库先行；contracts libraryRef 联合解冻后对齐）', () => {
    expect(STAGE_LIBRARY_IDS).toHaveLength(10);
    expect(Object.keys(STAGE_LIBRARY).sort()).toEqual([...STAGE_LIBRARY_IDS].sort());
    for (const id of STAGE_LIBRARY_IDS) {
      const def = STAGE_LIBRARY[id];
      expect(def.libraryRef).toBe(id);
      expect(def.name.length).toBeGreaterThan(0);
    }
  });

  it('每阶段都有默认产物类型', () => {
    for (const id of STAGE_LIBRARY_IDS) {
      expect(STAGE_LIBRARY[id].artifactTypes.length, `阶段 ${id} 缺默认产物类型`).toBeGreaterThan(0);
    }
  });

  it('必做/可选语义：test-case 必做、test-strategy/code-review 与 cicd 可选，其余核心阶段必做', () => {
    expect(STAGE_LIBRARY['test-case'].mandatory).toBe(true);
    expect(STAGE_LIBRARY['test-strategy'].mandatory).toBe(false);
    expect(STAGE_LIBRARY['test-strategy'].defaultOptional).toBe(true);
    expect(STAGE_LIBRARY.cicd.mandatory).toBe(false);
    expect(STAGE_LIBRARY['code-review'].mandatory).toBe(false); // 小循环 code-review 可选（默认模板里启用）
    for (const id of ['prepare', 'requirement', 'architecture', 'develop', 'test', 'document'] as const) {
      expect(STAGE_LIBRARY[id].mandatory, `阶段 ${id} 应为必做`).toBe(true);
    }
  });

  it('小循环（缺口⑦）code-review 阶段：代码评审（第二双眼睛），产出 code-review-result，打回语义默认不阻断', () => {
    const cr = STAGE_LIBRARY['code-review'];
    expect(cr.name).toBe('代码评审（小循环）');
    expect(cr.nature).toBe('ai-driven');
    expect(cr.artifactTypes).toEqual(['code-review-result']);
    expect(cr.defaultPromptRef).toBe('prompt/cr');
    expect(cr.defaultMode).toBe('ai');
    expect(cr.defaultOptional).toBe(false);
    expect(cr.defaultHumanGate?.enabled).toBe(false); // 评审结论（CodeReviewResult）驱动，人工 Gate 默认关
  });

  it('test 阶段默认产物类型为测试结果报告（TestResultReport，契约已冻结）', () => {
    expect(STAGE_LIBRARY.test.artifactTypes).toEqual(['test-result-report']);
  });

  it('门禁默认符合 §5.3 表：test-case 带覆盖率门禁、develop 带 L3 shadow、test-case 人工把关阻断', () => {
    expect(STAGE_LIBRARY['test-case'].defaultGates.l2?.rules).toContain('ac-mapping-coverage');
    expect(STAGE_LIBRARY.develop.defaultGates.l3?.mode).toBe('shadow');
    expect(STAGE_LIBRARY['test-case'].defaultHumanGate?.blocking).toBe(true);
    expect(STAGE_LIBRARY['test-case'].defaultHumanGate?.nodes).toContain('test-case-review');
    expect(STAGE_LIBRARY.develop.defaultHumanGate?.enabled).toBe(false); // dev-verify 默认关
    expect(STAGE_LIBRARY.prepare.defaultHumanGate?.enabled).toBe(true);
  });

  it('内置默认全局模板：合法（通过 F-1005）且 8 节点、无 CI/CD', () => {
    const tpl = getDefaultGlobalTemplate();
    expect(tpl.id).toBe('global/dlc-default');
    expect(tpl.scope).toBe('global');
    expect(tpl.nodes.map((n) => n.stageId)).not.toContain('cicd');
    const result = validateFlowTemplate(tpl);
    expect(result.valid, result.errors.join('; ')).toBe(true);
  });
});

describe('E2 打回/回退上限按模板可配置', () => {
  it('阶段库 reworkLimits：develop 带 maxRollbacks（回退开发次数）、code-review 带 maxCrRejects（CR 单独打回），其余阶段缺省', () => {
    expect(STAGE_LIBRARY.develop.reworkLimits).toEqual({ maxRollbacks: 3 });
    expect(STAGE_LIBRARY['code-review'].reworkLimits).toEqual({ maxCrRejects: 3 });
    // 其余阶段未配置 → undefined（引擎走全局默认，向后兼容）
    expect(STAGE_LIBRARY.test.reworkLimits).toBeUndefined();
    expect(STAGE_LIBRARY.prepare.reworkLimits).toBeUndefined();
  });

  it('createReworkLimitsResolver：按模板节点解析（libraryRef → 阶段库默认），overrides 就近覆盖，未配置阶段返回 undefined', () => {
    const resolver = createReworkLimitsResolver(
      {
        nodes: [
          { stageId: 'develop', libraryRef: 'develop', dependsOn: [] },
          { stageId: 'code-review', libraryRef: 'code-review', dependsOn: [] },
          { stageId: 'test', libraryRef: 'test', dependsOn: [] },
        ],
      },
      { 'code-review': { maxCrRejects: 1 } }, // 模板/项目级覆盖
    );
    expect(resolver('develop')).toEqual({ maxRollbacks: 3 }); // 阶段库默认
    expect(resolver('code-review')).toEqual({ maxCrRejects: 1 }); // overrides 覆盖阶段库默认
    expect(resolver('test')).toBeUndefined(); // 无配置 → 引擎走全局默认
  });

  it('createReworkLimitsResolver：默认全局模板解析出 develop/code-review 上限（组合根注入 orc-flow resolveReworkLimits 的典型接线）', () => {
    const tpl = getDefaultGlobalTemplate();
    const resolver = createReworkLimitsResolver(tpl);
    expect(resolver('develop')).toEqual({ maxRollbacks: 3 });
    expect(resolver('code-review')).toBeUndefined(); // 默认全局模板无 code-review 节点
  });
});
