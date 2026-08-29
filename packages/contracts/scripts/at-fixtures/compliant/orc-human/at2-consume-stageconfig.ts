// AT-2 合规样例：orc-human 只消费 01 下发的 StageConfig，不 import、不调用配置库读取 API（ADR-004）
import type { StageConfig, HumanGateDecision } from '@dlc/contracts';

export async function decide(cfg: StageConfig, decision: HumanGateDecision) {
  // 只读下发快照内的配置片段，不侧读配置库
  return {
    enabled: cfg.humanGate?.enabled ?? false,
    decision,
  };
}
