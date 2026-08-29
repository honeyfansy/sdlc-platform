// AT-1 合规样例：orc-gate 只 import @dlc/contracts（外部契约），无跨包引用
import { GateChain, GateReport } from '@dlc/contracts';

export async function runL1(chain: GateChain): Promise<GateReport> {
  return chain.decide();
}
