import { describe, expect, it } from 'vitest';
import { DEFAULT_TEMPLATE_REF, resolveTeamTemplate } from '../src/team-template.js';
import type { Team } from '../src/types.js';

function team(overrides: Partial<Team> = {}): Team {
  return { id: 't1', code: 'flight', name: '机票团队', ...overrides };
}

describe('resolveTeamTemplate（模板继承：二级 > 一级 > 默认）', () => {
  it('二级团队自己挂了模板 → 优先用二级自己的（覆盖一级）', () => {
    const child = team({ templateRefId: 'dlc/lite', templateRefVersion: 'v2.0.0' });
    const parent = team({ id: 'p1', code: 'flight', templateRefId: 'dlc/default-flow', templateRefVersion: 'v1.0.0' });
    expect(resolveTeamTemplate(child, parent)).toEqual({ templateRefId: 'dlc/lite', templateRefVersion: 'v2.0.0' });
  });

  it('二级团队没挂模板 → 继承一级父团队挂的模板', () => {
    const child = team({ id: 'c1', code: 'flight-inner', parentId: 'p1' });
    const parent = team({ id: 'p1', code: 'flight', templateRefId: 'dlc/custom', templateRefVersion: 'v3.1.0' });
    expect(resolveTeamTemplate(child, parent)).toEqual({ templateRefId: 'dlc/custom', templateRefVersion: 'v3.1.0' });
  });

  it('二级团队模板缺版本 → 继承父团队版本，再回退默认版本', () => {
    const child = team({ id: 'c1', code: 'flight-inner', templateRefId: 'dlc/lite' });
    const parent = team({ id: 'p1', code: 'flight', templateRefVersion: 'v2.2.0' });
    expect(resolveTeamTemplate(child, parent)).toEqual({ templateRefId: 'dlc/lite', templateRefVersion: 'v2.2.0' });

    const noParentVersion = team({ id: 'c2', code: 'hotel-inner', templateRefId: 'dlc/lite' });
    expect(resolveTeamTemplate(noParentVersion, undefined)).toEqual({
      templateRefId: 'dlc/lite',
      templateRefVersion: DEFAULT_TEMPLATE_REF.templateRefVersion,
    });
  });

  it('一级团队挂了模板（无父）→ 用一级自己的', () => {
    const parent = team({ id: 'p1', code: 'flight', templateRefId: 'dlc/slim', templateRefVersion: 'v1.0.0' });
    expect(resolveTeamTemplate(parent, undefined)).toEqual({ templateRefId: 'dlc/slim', templateRefVersion: 'v1.0.0' });
  });

  it('都没挂模板 → 回退默认 dlc/default-flow', () => {
    expect(resolveTeamTemplate(team(), undefined)).toEqual(DEFAULT_TEMPLATE_REF);
    expect(resolveTeamTemplate(undefined, undefined)).toEqual(DEFAULT_TEMPLATE_REF);
  });

  it('templateRefId 为空白字符串视为未挂载（走继承/默认）', () => {
    const child = team({ id: 'c1', code: 'flight-inner', templateRefId: '  ' });
    const parent = team({ id: 'p1', code: 'flight', templateRefId: 'dlc/custom', templateRefVersion: 'v1.0.0' });
    expect(resolveTeamTemplate(child, parent)).toEqual({ templateRefId: 'dlc/custom', templateRefVersion: 'v1.0.0' });
  });

  it('自定义 defaultRef 生效', () => {
    expect(resolveTeamTemplate(team(), undefined, { templateRefId: 'dlc/custom-default', templateRefVersion: 'v9.9.9' })).toEqual(
      { templateRefId: 'dlc/custom-default', templateRefVersion: 'v9.9.9' },
    );
  });
});
