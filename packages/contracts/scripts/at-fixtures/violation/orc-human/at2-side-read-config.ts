// AT-2 违规样例：orc-human 侧读配置库（只应消费 01 下发的 StageConfig，ADR-004）
import { mergeAndLock } from '@dlc/orc-config'; // ✗ import 配置库（05）读取 API
import type { StageConfig } from '@dlc/contracts';

export async function decide(stage: StageConfig): Promise<string> {
  const merged = await mergeAndLock('proj-1', 'global'); // ✗ 直接读配置库快照
  return merged.templateRef.id;
}
