// AT-3 违规样例：orc-gate 直写 StageState（旁路状态机，ADR-003）
import type { StageState } from '@dlc/contracts-internal';

export function onL1Blocked(st: StageState): void {
  st.status = 'blocked'; // ✗ 非 orc-flow 包直写 status（状态变更只能经 orc-flow 的 transit）
  st.l3BlockStreak = 3; // ✗ 直改内部字段
}
