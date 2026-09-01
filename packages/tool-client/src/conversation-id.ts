/**
 * @dlc/tool-client — conversation_id 确定性推导（与 Python packages/sidecar/app/conversation.py 对齐）。
 *
 * conversation_id = uuid5(CONVERSATION_NS, `${projectId}/${stageId}/${goalRef or ''}`)
 * 同一 (projectId, stageId, goalRef) 组合在任何时刻推导出同一个 uuid5；goalRef 缺省与空串等价。
 *
 * namespace 常量 CONVERSATION_NS = uuid5(NAMESPACE_URL, "dlc.sidecar.conversation.v1")，与 Python 侧
 * 实测固化值一致，作为跨语言算法一致性锚点（黄金测试见 tests/conversation-id.test.ts）。
 */
import { createHash } from 'node:crypto';

const NAMESPACE_URL = Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex');
const CONVERSATION_NS = uuidV5(NAMESPACE_URL, 'dlc.sidecar.conversation.v1');

function uuidV5(namespace: Buffer, name: string): Buffer {
  const h = createHash('sha1');
  h.update(namespace);
  h.update(Buffer.from(name, 'utf8'));
  const d = h.digest();
  // sha1 digest 恒为 20 字节，d[6]/d[8] 必存在；`?? 0` 仅为满足 noUncheckedIndexedAccess
  d[6] = ((d[6] ?? 0) & 0x0f) | 0x50;
  d[8] = ((d[8] ?? 0) & 0x3f) | 0x80;
  return d.subarray(0, 16);
}

function formatUuid(b: Buffer): string {
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function generateConversationId(projectId: string, stageId: string, goalRef?: string): string {
  return formatUuid(uuidV5(CONVERSATION_NS, `${projectId}/${stageId}/${goalRef ?? ''}`));
}
