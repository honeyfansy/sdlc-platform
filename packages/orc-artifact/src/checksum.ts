/**
 * M-ORC-04 产物契约库 — sha256 checksum 工具。
 *
 * string 与 Uint8Array（含 Buffer）内容统一转 Buffer 处理（UTF-8），保证
 * 同一内容的两种表示得到相同 checksum（幂等判定基准）。
 */
import { createHash } from 'node:crypto';

/** string | Uint8Array（含 Buffer）→ Buffer（UTF-8；Uint8Array 拷贝元素，不共享底层 buffer） */
export function toBuffer(content: string | Uint8Array): Buffer {
  return typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
}

/** sha256 hex 摘要（权威 checksum 由内容实时计算，不信任调用方传入的 checksum） */
export function sha256(content: string | Uint8Array): string {
  return createHash('sha256').update(toBuffer(content)).digest('hex');
}
