/**
 * F-1000a 阶段库：9 预置阶段，各自带默认产物类型/门禁默认/人工把关默认/提示词默认。
 */
import { describe, it, expect } from 'vitest';
import {
  STAGE_LIBRARY,
  STAGE_LIBRARY_IDS,
  getDefaultGlobalTemplate,
} from '../src/stage-library.js';
import { validateFlowTemplate } from '../src/validator.js';

describe('F-1000a 阶段库（9 预置阶段）', () => {
  it('恰好 9 个预置阶段，id 与 contracts 的 libraryRef 一致', () => {
    expect(STAGE_LIBRARY_IDS).toHaveLength(9);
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

  it('必做/可选语义：test-case 必做、test-prep 与 cicd 可选，其余核心阶段必做', () => {
    expect(STAGE_LIBRARY['test-case'].mandatory).toBe(true);
    expect(STAGE_LIBRARY['test-prep'].mandatory).toBe(false);
    expect(STAGE_LIBRARY['test-prep'].defaultOptional).toBe(true);
    expect(STAGE_LIBRARY.cicd.mandatory).toBe(false);
    for (const id of ['prepare', 'req', 'arch', 'dev', 'test', 'doc'] as const) {
      expect(STAGE_LIBRARY[id].mandatory, `阶段 ${id} 应为必做`).toBe(true);
    }
  });

  it('门禁默认符合 §5.3 表：test-case 带覆盖率门禁、dev 带 L3 shadow、test-case 人工把关阻断', () => {
    expect(STAGE_LIBRARY['test-case'].defaultGates.l2?.rules).toContain('ac-mapping-coverage');
    expect(STAGE_LIBRARY.dev.defaultGates.l3?.mode).toBe('shadow');
    expect(STAGE_LIBRARY['test-case'].defaultHumanGate?.blocking).toBe(true);
    expect(STAGE_LIBRARY['test-case'].defaultHumanGate?.nodes).toContain('test-case-review');
    expect(STAGE_LIBRARY.dev.defaultHumanGate?.enabled).toBe(false); // dev-verify 默认关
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
