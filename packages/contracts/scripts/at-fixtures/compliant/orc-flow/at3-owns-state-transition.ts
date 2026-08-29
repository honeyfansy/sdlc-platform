// AT-3 合规样例：orc-flow 是状态机唯一属主，允许 import 转移 API、调用 transit、写 status（ADR-003）
import { StageStateMachine } from '@dlc/contracts-internal';

export function onApprove(sm: StageStateMachine, requestId: string): void {
  sm.transit('approve', { requestId }); // ✓ 属主模块内的唯一状态转移入口
}
