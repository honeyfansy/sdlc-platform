import { describe, expect, it } from 'vitest';
import { canMaintainTeam, isGlobalAdmin, isTeamLead, isTeamSubAdmin } from '@dlc/org';

describe('org 权限纯函数', () => {
  it('isGlobalAdmin：仅 isGlobalAdmin===true 为超管', () => {
    expect(isGlobalAdmin(undefined)).toBe(false);
    expect(isGlobalAdmin({ id: 'u1' } as never)).toBe(false);
    expect(isGlobalAdmin({ id: 'u1', isGlobalAdmin: true } as never)).toBe(true);
  });
  it('isTeamLead：role===lead', () => {
    expect(isTeamLead({ id: 'm1', role: 'lead' } as never)).toBe(true);
    expect(isTeamLead({ id: 'm2', role: 'member' } as never)).toBe(false);
    expect(isTeamLead(undefined)).toBe(false);
  });
  it('isTeamSubAdmin：lead 隐式 + subAdmin 显式', () => {
    expect(isTeamSubAdmin({ id: 'm1', role: 'lead' } as never)).toBe(true);
    expect(isTeamSubAdmin({ id: 'm2', role: 'member', subAdmin: true } as never)).toBe(true);
    expect(isTeamSubAdmin({ id: 'm3', role: 'member' } as never)).toBe(false);
  });
  it('canMaintainTeam：超管或子管理员', () => {
    expect(canMaintainTeam({ id: 'u', isGlobalAdmin: true } as never, undefined)).toBe(true);
    expect(canMaintainTeam(undefined, { id: 'm', role: 'lead' } as never)).toBe(true);
    expect(canMaintainTeam(undefined, { id: 'm', role: 'member' } as never)).toBe(false);
  });
});
