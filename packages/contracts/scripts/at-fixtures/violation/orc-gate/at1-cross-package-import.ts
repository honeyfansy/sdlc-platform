// AT-1 违规样例：orc-gate 直接 import orc-artifact 的内部实现（跨包引用）
import { ArtifactStore } from '@dlc/orc-artifact/internal/store'; // ✗ 跨包引用：仅允许 import @dlc/contracts
import { GateChain } from '@dlc/contracts'; // ✓ 契约包允许

export async function runGate(chain: GateChain): Promise<void> {
  const store = new ArtifactStore();
  await store.persist(chain.lastReport);
}
