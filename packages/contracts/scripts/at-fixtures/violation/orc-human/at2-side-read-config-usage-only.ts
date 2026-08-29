// AT-2 违规样例（仅调用面）：未 import 也经注入/全局单例调用配置读取 API（绕过 import 检查）
import type { StageConfig } from '@dlc/contracts';

// 模拟经依赖注入拿到配置库读取器（绕过静态 import 检查）
declare const configReader: { getConfigSnapshot: (stageId: string) => unknown };

export async function decide(stage: StageConfig): Promise<unknown> {
  const snapshot = readConfigSnapshot(stage.stageId); // ✗ 配置读取 API 调用面
  return configReader.getConfigSnapshot(stage.stageId); // ✗ 同上
}

function readConfigSnapshot(stageId: string): unknown {
  return { stageId, gates: [] };
}
