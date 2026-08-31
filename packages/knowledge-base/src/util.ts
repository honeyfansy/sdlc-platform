/**
 * @dlc/knowledge-base — 内部工具（纯函数）。
 *
 * InMemory 与 Postgres 双实现共享：确定性哈希、清洗、时间戳/ID 生成、克隆等，
 * 避免两份实现各自拷贝导致行为漂移。仅 cleanProjectSpecific 通过 index.ts re-export
 * 保持公共面稳定；其余均为包内私有。
 */

export const DEFAULT_CONFIDENCE = 0.5;

/** 确定性字符串哈希（djb2 变体）：同 id 恒同值，供 10% 抽检确定性取样。 */
export function stableHash(str: string): number {
  let h = 5381;
  for (let i = 0; i < str.length; i++) {
    h = ((h * 33) ^ str.charCodeAt(i)) >>> 0;
  }
  return h;
}

export function unionTags(base: string[], extra?: string[]): string[] {
  return [...new Set([...base, ...(extra ?? [])])];
}

export function now(): string {
  return new Date().toISOString();
}

export function uuid(): string {
  return crypto.randomUUID();
}

/**
 * MVP 清洗（去「项目特定信息」的简单规则，approveImport 入库前执行）：
 *  - strip 内容中形如 `project=xxx` / `projectId=xxx` 的键值片段；
 *  - strip 内容中形如 `http://internal/...` 的内网地址（保留外部 public 链接）；
 *  - 压缩多余空白。
 * 集成阶段：换成可配置规则集（按 space/type 分级清洗 + 清洗前后 diff 供人工复核）。
 */
export function cleanProjectSpecific(content: string): string {
  return content
    .replace(/(^|[\s,;])(project(?:Id)?)=[^\s,;]+/gi, '$1')
    .replace(/https?:\/\/internal\S*/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}
