/**
 * @dlc/identity-connector — 变更单执行端（阶段 #4）。
 *
 * 职责边界：
 *   - 连接器只执行"已确认"的变更单，不判断语义（合并/拆分人已在页面确认）。
 *   - 数据归属迁移、旧 space 归档通过端口（ApplyPorts）交给组合层实现，
 *     本模块保持叶子包零依赖、纯逻辑可测。
 *   - 部分失败不抛异常中断，而是收集 errors 供上层重试；只有全部成功才返回 clean=true。
 */

import type { ApplyPorts, ApplyResult, ConfirmedChange } from './types.js';

/** 执行一条已确认变更单：迁移数据 → 迁移成员 → 归档旧 space。 */
export async function applyConfirmedChange(
  change: ConfirmedChange,
  ports: ApplyPorts,
): Promise<ApplyResult> {
  const result: ApplyResult = {
    changeRequestId: change.id,
    movedData: 0,
    archivedSpaces: 0,
    errors: [],
  };

  if (change.status !== 'confirmed') {
    result.errors.push(`变更单状态不是 confirmed（当前 ${change.status}），拒绝执行`);
    return result;
  }
  const target = change.resolution?.targetSpaceId;
  if (target === undefined || target === '') {
    result.errors.push('缺少 resolution.targetSpaceId，拒绝执行');
    return result;
  }

  // 1. 数据归属迁移：只迁受影响的数据，不碰其它数据
  for (const item of change.affectedData ?? []) {
    try {
      await ports.moveData(item.type, item.id, item.spaceId, target);
      result.movedData += 1;
    } catch (err) {
      result.errors.push(`迁移数据 ${item.type}:${item.id} 失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2. 成员关系迁移（可选端口）
  if (ports.moveMembership !== undefined) {
    for (const fromRef of change.disappearedRefs ?? []) {
      try {
        await ports.moveMembership(fromRef, target);
      } catch (err) {
        result.errors.push(`迁移成员 ${fromRef} 失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // 3. 归档旧 space（只读保留，不删除）
  for (const spaceId of change.disappearedRefs ?? []) {
    try {
      await ports.archiveSpace(spaceId);
      result.archivedSpaces += 1;
    } catch (err) {
      result.errors.push(`归档 space ${spaceId} 失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return result;
}

/** 批量执行：逐条处理，返回每条结果。 */
export async function applyConfirmedChanges(
  changes: ConfirmedChange[],
  ports: ApplyPorts,
): Promise<ApplyResult[]> {
  const results: ApplyResult[] = [];
  for (const change of changes) {
    results.push(await applyConfirmedChange(change, ports));
  }
  return results;
}

/** 是否全部成功（供调用方决定是否把变更单标记为 applied）。 */
export function isClean(result: ApplyResult): boolean {
  return result.errors.length === 0;
}
